import Foundation
import Observation

struct ChatStart: Identifiable {
    let id = UUID()
    var tool: Tool?
    var conversation: Conversation?
    var repair = false

    var key: String {
        if let tool { return "modify/" + tool.id + "/" + (conversation?.id ?? "current") }
        return "create"
    }

    var title: String {
        if repair { return String(localized: "Fix with agent") }
        if let tool { return tool.title }
        return String(localized: "New artifact")
    }
}

struct ChatDraft: Codable {
    var message = ""
    var stream: ChatStream?
    var submitted: ChatRequest?

    mutating func acknowledge(_ requestID: String) {
        guard let sent = submitted, sent.requestId == requestID else { return }
        if sent.message == message { message = "" }
        submitted = nil
    }
}

@Observable @MainActor
final class ChatModel {
    let start: ChatStart
    private let library: LibrarySession
    private let client: DeviceClient
    private let file: AuthorDrafts
    enum Submission {
        case message(String)
        case response(Questions, [ChatAnswer]?, String?)
        case theme(ThemeRequest, ThemeRequest.Action)
    }

    /// What the person is asked to allow: one submission, under the access to
    /// saved data the question describes.
    struct Approval {
        let submission: Submission
        let savedDataPrivate: Bool
    }

    // Authorization stays in this presentation. Reopening a saved chat
    // can fetch its history but sharing new text requires another decision.
    // So does a change in the agent’s access to saved data.
    private var allowedAccess: Bool?
    /// The saved-data access to send under: what the person allowed, while it is
    /// still what the server last said. Never the server’s newer value.
    private var approvedPrivacy: Bool? { allowedAccess == savedDataPrivate ? allowedAccess : nil }
    var awaitingApproval: Approval?
    var serviceName: String { client.enrollment.customServer(defaultWebsite: library.defaultWebsite) ?? "Jigsmith" }
    private var draft = ChatDraft()
    private var opened = false
    private var active = false
    @ObservationIgnored private var observer: Task<Void, Never>?
    @ObservationIgnored private var writer: Task<Void, Never>?
    private(set) var update: ChatUpdate?
    private let preview = LiveReview()
    var review: WidgetReview? { preview.value }
    private(set) var result: Tool?
    private(set) var availability: AgentStatus?
    private(set) var settings: ArtifactSettings?
    /// What the server last said. Unknown counts as shared, so the chat never
    /// promises more privacy than the server confirmed.
    private(set) var savedDataPrivate = false
    private(set) var problem: String?
    private(set) var busy = false
    private(set) var reconnecting = false

    init(_ start: ChatStart, client: DeviceClient, library: LibrarySession) {
        self.start = start
        self.library = library
        self.client = client
        file = AuthorDrafts(client, key: "chat/" + start.key)
    }

    var message: String {
        get { draft.message }
        set {
            draft.message = newValue
            writer?.cancel()
            writer = Task {
                try? await Task.sleep(for: .milliseconds(300))
                if !Task.isCancelled { persist() }
            }
        }
    }

    var uncertain: Bool { draft.submitted != nil && !busy }
    var running: Bool { update?.running == true }
    var canSend: Bool {
        !busy && !reconnecting && !uncertain && !running && availability == .ready &&
        hasMessage && message.utf8.count <= 16_384
    }
    /// The draft can go out as a reply to the open questions.
    var canReply: Bool { !busy && hasMessage && !QuestionDraft.isTooLong(message) }
    private var hasMessage: Bool { !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    func enter() async {
        active = true
        if !opened {
            opened = true
            do {
                if let stored = try file.load(ChatDraft.self) { draft = stored }
                if start.repair && draft.message.isEmpty {
                    draft.message = String(localized: "Check my Home Screen widget against this artifact’s current source and saved data. Repair any errors and preserve my history. Explain any change in access.")
                }
            } catch { fail(error) }
        }
        await reconnect()
    }

    func leave() {
        active = false
        observer?.cancel()
        writer?.cancel()
        if opened { persist() }
    }

    private func persist() {
        if draft.stream == nil && draft.message.isEmpty && draft.submitted == nil {
            file.remove()
            return
        }
        do { try file.save(draft) }
        catch { problem = String(localized: "Couldn’t save the draft on this device. Unlock it and try again.") }
    }

    func reconnect() async {
        guard !busy, !reconnecting else { return }
        reconnecting = true
        defer { reconnecting = false }
        observer?.cancel()
        problem = nil
        do {
            if let stream = draft.stream, let snapshot = try await latest(stream) {
                // A web or widget edit can change data without advancing this chat.
                let unchanged = update?.saved == snapshot.saved && review != nil
                try await install(snapshot, for: stream)
                if unchanged { await refreshReview() }
                observe(stream)
            }
            availability = try await client.chatStatus()
            await loadSettings()
        } catch { fail(error) }
    }

    /// Reads the chat, or ends it here when the server no longer has it. Only
    /// this request says so: the artifact or its preview can be missing while
    /// the agent still works.
    private func latest(_ stream: ChatStream, after revision: UInt64 = 0) async throws -> ChatUpdate? {
        do { return try await client.updates(stream, after: revision) }
        catch MobileError.missing {
            if !Task.isCancelled, draft.stream == stream { end() }
            return nil
        }
    }

    private func end() {
        draft.stream = nil
        update = nil
        preview.clear()
        result = nil
        persist()
        problem = String(localized: "This chat has ended. Check the artifact and its history before sending a new message.")
    }

    /// Reads the settings of the artifact this chat is about, if it has one.
    func loadSettings() async {
        guard let tool = start.tool ?? result, tool.owned else { return }
        guard let current = try? await client.settings(tool) else { return }
        settings = current
        savedDataPrivate = current.agentStatePrivate
    }

    private func requestApproval(_ submission: Submission) async {
        busy = true
        defer { busy = false }
        // The notice says what the agent can see, so read that again first.
        await loadSettings()
        awaitingApproval = Approval(submission: submission, savedDataPrivate: savedDataPrivate)
    }

    func allow(_ approval: Approval) async {
        guard active, library.client?.enrollment == client.enrollment else { return }
        allowedAccess = approval.savedDataPrivate
        switch approval.submission {
        case .message(let value):
            if message == value { await send() }
        case .response(let question, let choices, let redirect):
            if update?.pending?.id == question.id && update?.pending?.revision == question.revision {
                await answer(question, choices: choices, redirect: redirect)
            }
        case .theme(let card, let action):
            if update?.theme?.id == card.id && update?.theme?.revision == card.revision {
                await answer(card, action)
            }
        }
    }

    func send() async {
        guard canSend else { return }
        guard let access = approvedPrivacy else { await requestApproval(.message(message)); return }
        let request = ChatRequest(message: message)
        busy = true
        defer { busy = false }
        problem = nil
        do {
            if draft.stream == nil {
                let snapshot = try await client.begin(start.tool, continuing: start.conversation)
                let stream = ChatStream(snapshot)
                draft.stream = stream
                persist()
                try await install(snapshot, for: stream)
                if snapshot.running { observe(stream); return }
            }
            guard let stream = draft.stream else { return }
            draft.submitted = request
            // Persist the identifier before sending. A killed client recovers
            // with a GET and never retries a possibly billable operation.
            try file.save(draft)
            try await client.submit(request, to: stream, savedDataPrivate: access)
            draft.acknowledge(request.requestId)
            persist()
            observe(stream, force: true)
        } catch {
            switch error {
            case MobileError.invalid, MobileError.savedDataChanged:
                draft.submitted = nil
                persist()
            default: break
            }
            fail(error)
            if let stream = draft.stream { observe(stream, force: true) }
        }
    }

    func discardUnconfirmed() {
        draft.submitted = nil
        persist()
    }

    func answer(_ prompt: Questions, choices: [ChatAnswer]? = nil, redirect: String? = nil) async {
        await respond(.response(prompt, choices, redirect)) { client, stream, access in
            try await client.respond(prompt, in: stream, savedDataPrivate: access,
                                     answers: choices, message: redirect)
            if redirect != nil { self.message = "" }
        }
    }

    func answer(_ card: ThemeRequest, _ action: ThemeRequest.Action) async {
        await respond(.theme(card, action)) { client, stream, access in
            try await client.respond(card, in: stream, savedDataPrivate: access, action: action)
        }
        await loadSettings()
    }

    private func respond(_ submission: Submission, _ deliver: (DeviceClient, ChatStream, Bool) async throws -> Void) async {
        guard !busy, let stream = draft.stream else { return }
        guard let access = approvedPrivacy else { await requestApproval(submission); return }
        busy = true
        defer { busy = false }
        problem = nil
        do { try await deliver(client, stream, access) }
        catch { fail(error) }
        observe(stream, force: true)
    }

    func stop() async {
        guard let stream = draft.stream, !busy else { return }
        busy = true
        defer { busy = false }
        do {
            try await client.stop(stream)
            observe(stream, force: true)
        } catch { fail(error) }
    }

    func finish() {
        guard !busy, !running, !uncertain else { leave(); return }
        let previous = draft.stream
        draft.stream = nil
        leave()
        if let previous {
            Task { [client] in try? await client.stop(previous, close: true) }
        }
    }

    private func observe(_ stream: ChatStream, force: Bool = false) {
        observer?.cancel()
        guard active, force || running else { return }
        observer = Task {
            var since = force ? 0 : update?.revision ?? 0
            do {
                repeat {
                    guard let snapshot = try await latest(stream, after: since) else { return }
                    try Task.checkCancellation()
                    try await install(snapshot, for: stream)
                    since = snapshot.revision
                    if !snapshot.running { return }
                    // Coalesce short delta bursts while still surfacing live text.
                    try await Task.sleep(for: .milliseconds(120))
                } while active && !Task.isCancelled
            } catch {
                if !Task.isCancelled { fail(error) }
            }
        }
    }

    private func install(_ incoming: ChatUpdate, for stream: ChatStream) async throws {
        guard draft.stream == stream else { return }
        let incoming = try incoming.checked(for: stream, tool: start.tool)
        if let update, ChatStream(update) == stream, incoming.revision < update.revision { return }
        let old = update
        update = incoming
        if let access = incoming.privateState { savedDataPrivate = access }
        if draft.submitted?.requestId == incoming.lastRequest {
            draft.acknowledge(incoming.lastRequest)
            persist()
            problem = nil
        }
        guard !incoming.artifactId.isEmpty, incoming.saved > 0,
              incoming.saved != old?.saved || (review == nil && incoming.homeSaved > 0)
        else { return }
        await library.didEdit(incoming.artifactId, using: client)
        guard draft.stream == stream, update?.saved == incoming.saved,
              let tool = library.tools.first(where: { $0.id == incoming.artifactId })
        else { return }
        result = tool
        preview.clear()
        await refreshReview()
    }

    func refreshReview() async {
        guard let tool = result, tool.hasHomeWidget, draft.stream != nil else { return }
        do { try await preview.refresh(tool, using: client, library: library) }
        catch { if !Task.isCancelled { fail(error) } }
    }

    private func fail(_ error: Error) {
        if error is CancellationError { return }
        library.handleExpiration(error, from: client)
        if case MobileError.savedDataChanged(let access) = error { savedDataPrivate = access }
        problem = error.localizedDescription
    }
}
