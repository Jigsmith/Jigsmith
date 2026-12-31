import SwiftUI

/// Answers in progress. One question is shown at a time.
struct QuestionDraft {
    let questions: [ChatQuestion]
    private(set) var position = 0
    private var picked: [String: [String]] = [:]
    private var written: [String: String] = [:]
    private var writing: Set<String> = []

    init(_ questions: [ChatQuestion]) { self.questions = questions }

    var current: ChatQuestion { questions[position] }
    var isLast: Bool { position == questions.count - 1 }
    var isWriting: Bool { current.choices.isEmpty || writing.contains(current.id) }
    /// Choices give way to a different answer, but stay beside an added detail.
    var showsChoices: Bool { current.multiSelect == true || !isWriting }
    var text: String {
        get { written[current.id] ?? "" }
        set { written[current.id] = newValue }
    }
    var answers: [ChatAnswer] { questions.compactMap(answer) }
    var answered: Bool { answer(current).map { !Self.isTooLong($0.text ?? "") } ?? false }

    /// The server’s limit, counted as it counts.
    static func isTooLong(_ answer: String) -> Bool { answer.unicodeScalars.count > 8_000 }

    func isPicked(_ option: ChatQuestion.Option) -> Bool {
        picked[current.id, default: []].contains(option.label)
    }

    mutating func pick(_ option: ChatQuestion.Option) {
        if current.multiSelect != true {
            picked[current.id] = [option.label]
        } else if isPicked(option) {
            picked[current.id]?.removeAll { $0 == option.label }
        } else {
            picked[current.id, default: []].append(option.label)
        }
    }

    mutating func toggleWriting() {
        if writing.remove(current.id) == nil { writing.insert(current.id) }
    }

    mutating func move(_ step: Int) {
        position = min(max(0, position + step), questions.count - 1)
    }

    /// Only what is on screen for a question counts as its answer.
    private func answer(_ question: ChatQuestion) -> ChatAnswer? {
        let writes = question.choices.isEmpty || writing.contains(question.id)
        let text = writes ? (written[question.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines) : ""
        let labels = question.multiSelect == true || !writes ? picked[question.id, default: []] : []
        guard !text.isEmpty || !labels.isEmpty else { return nil }
        return ChatAnswer(id: question.id, selected: labels.isEmpty ? nil : labels, text: text.isEmpty ? nil : text)
    }
}

struct QuestionForm: View {
    let model: ChatModel
    let request: Questions
    let scroll: ScrollViewProxy
    /// Whether the person is typing an answer.
    let writing: FocusState<Bool>.Binding
    @State private var draft: QuestionDraft
    @State private var skipping = false
    @AccessibilityFocusState private var reading: Bool

    init(model: ChatModel, request: Questions, scroll: ScrollViewProxy, writing: FocusState<Bool>.Binding) {
        self.model = model
        self.request = request
        self.scroll = scroll
        self.writing = writing
        _draft = State(initialValue: QuestionDraft(request.questions))
    }

    var body: some View {
        let question = draft.current
        VStack(alignment: .leading, spacing: 16) {
            if draft.questions.count > 1 {
                Text("Question \(draft.position + 1) of \(draft.questions.count)")
                    .font(.footnote).foregroundStyle(.mutedInk)
            }
            Text(verbatim: question.question).font(.headline)
                .accessibilityAddTraits(.isHeader).accessibilityFocused($reading)
            if draft.showsChoices && !question.choices.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    if question.multiSelect == true { Text("Choose one or more.").font(.footnote) }
                    ForEach(question.choices, id: \.label) { choice($0) }
                }
            }
            if draft.isWriting {
                TextField("Your answer…", text: $draft.text, axis: .vertical)
                    .textFieldStyle(.roundedBorder)
                    .focused(writing)
                    .accessibilityIdentifier("question-answer")
                if QuestionDraft.isTooLong(draft.text) {
                    Text("Shorten your answer to 8,000 characters.").font(.caption)
                }
            }
            if !question.choices.isEmpty { alternative(question) }
            HStack(spacing: 12) {
                if draft.position > 0 { Button("Back") { move(-1) }.buttonStyle(.bordered) }
                Button(draft.isLast ? "Send answers" : "Next") {
                    if draft.isLast { Task { await model.answer(request, choices: draft.answers) } }
                    else { move(1) }
                }
                .buttonStyle(.borderedProminent).foregroundStyle(.panel)
                .disabled(!draft.answered)
            }
            .id("next")
            Button("Skip questions") { skipping = true }
                .confirmationDialog("Skip these questions? Your draft answers won’t be sent.",
                                    isPresented: $skipping, titleVisibility: .visible) {
                    Button("Skip questions", role: .destructive) { Task { await model.answer(request) } }
                    Button("Keep answering", role: .cancel) {}
                }
        }
        .padding(16).frame(maxWidth: .infinity, alignment: .leading)
        .background(.panel, in: RoundedRectangle(cornerRadius: 16))
        .disabled(model.busy)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { _ in
            if writing.wrappedValue { showButtons() }
        }
        // The keyboard can already be up, from the composer.
        .onChange(of: writing.wrappedValue) { _, writing in if writing { showButtons() } }
        .onChange(of: draft.position) { scroll.scrollTo(request.id, anchor: .top) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Questions from the agent")
    }

    /// Brings the buttons above the keyboard along with the field.
    private func showButtons() {
        withAnimation { scroll.scrollTo("next", anchor: .bottom) }
    }

    private func move(_ step: Int) {
        writing.wrappedValue = false
        draft.move(step)
        reading = true
    }

    @ViewBuilder private func alternative(_ question: ChatQuestion) -> some View {
        Button {
            draft.toggleWriting()
            writing.wrappedValue = draft.isWriting
        } label: {
            Group {
                if question.multiSelect == true {
                    Text(draft.isWriting ? "Remove detail" : "Add a detail")
                } else {
                    Text(draft.isWriting ? "Show choices" : "Write a different answer")
                }
            }
            .multilineTextAlignment(.leading)
        }
        .font(.callout)
    }

    private func choice(_ option: ChatQuestion.Option) -> some View {
        let selected = draft.isPicked(option)
        let marks = draft.current.multiSelect == true ? ("checkmark.square.fill", "square") : ("checkmark.circle.fill", "circle")
        return Button { draft.pick(option) } label: {
            HStack {
                Image(systemName: selected ? marks.0 : marks.1)
                VStack(alignment: .leading) {
                    Text(verbatim: option.label)
                    if let detail = option.description { Text(verbatim: detail).font(.footnote) }
                }
            }
            .multilineTextAlignment(.leading)
            .frame(minHeight: 44)
        }
        .accessibilityAddTraits(selected ? [.isSelected] : [])
    }
}
