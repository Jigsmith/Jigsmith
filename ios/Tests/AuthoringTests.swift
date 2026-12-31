import Foundation
import XCTest
@testable import Jigsmith

final class AuthoringTests: XCTestCase {
    func testProtectedDraftCannotCrossEnrollmentOrResurrectAfterSignOut() throws {
        let temp = URL.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: temp) }
        let shared = temp.appending(component: "shared")
        let root = temp.appending(component: "private")
        let vault = try DeviceVault(directory: shared)
        func enroll() throws -> AuthorDrafts {
            let account = Enrollment(generation: UUID(), address: "https://example.test", device: "same")
            try JSONEncoder().encode(SharedDocument(enrollment: account))
                .write(to: shared.appending(component: "account.json"))
            return AuthorDrafts(DeviceClient(enrollment: account, audience: .app, vault: vault),
                                key: "chat/create", root: root)
        }
        let first = try enroll()
        let request = ChatRequest(message: "An unfinished message")
        try first.save(ChatDraft(message: request.message, submitted: request))
        let draft = try XCTUnwrap(first.load(ChatDraft.self))
        XCTAssertEqual(draft.message, request.message)
        XCTAssertEqual(draft.submitted?.requestId, request.requestId)
        XCTAssertEqual(try root.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        let second = try enroll()
        XCTAssertNil(try second.load(ChatDraft.self))
        AuthorDrafts.purge(root: root)
        XCTAssertThrowsError(try first.save(draft))
        XCTAssertThrowsError(try first.load(ChatDraft.self))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path), [])
    }

    @MainActor
    func testExpiredTemplateRequestCannotResetAnotherSignIn() async throws {
        let directory = URL.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let vault = try DeviceVault(directory: directory)
        func signIn() -> DeviceClient {
            let enrollment = Enrollment(generation: UUID(), address: "https://example.test", device: "same")
            return DeviceClient(enrollment: enrollment, audience: .app, vault: vault)
        }
        let previous = signIn()
        let current = signIn()
        try JSONEncoder().encode(SharedDocument(enrollment: current.enrollment))
            .write(to: directory.appending(component: "account.json"))
        let library = LibrarySession(home: HomeManager(current))
        library.path = [Tool(id: "reading", title: "Books", role: "owner", hasHomeWidget: false)]
        let templates = TemplateModel(client: previous, library: library)
        // The vault rejects the superseded request before Keychain or the network.
        await templates.load()
        XCTAssertEqual(templates.problem, MobileError.expired.localizedDescription)
        XCTAssertEqual(library.client?.enrollment, current.enrollment)
        XCTAssertEqual(library.path.map(\.id), ["reading"])
        XCTAssertNil(library.message)
        XCTAssertEqual(try vault.current(), current.enrollment)
    }

    func testLateDeliveryDoesNotClearNewerInput() {
        let sent = ChatRequest(message: "First")
        var draft = ChatDraft(message: "Second", submitted: sent)
        draft.acknowledge("other")
        XCTAssertEqual(draft.submitted?.requestId, sent.requestId)
        draft.acknowledge(sent.requestId)
        XCTAssertNil(draft.submitted)
        XCTAssertEqual(draft.message, "Second")
        draft.submitted = ChatRequest(message: "Second")
        let id = draft.submitted!.requestId
        draft.acknowledge(id)
        XCTAssertEqual(draft.message, "")
    }

    func testForegroundStreamAndConditionalEdits() throws {
        let raw = #"{"session_id":"s1","stream_id":"8794e520-a651-4784-84d1-251161eeb168","artifact_id":"reading","revision":1,"phase":"working","last_request":"","saved":1,"home_saved":1,"messages":[]}"#
        let update = try Wire.decode(ChatUpdate.self, from: Data(raw.utf8)).checked()
        let stream = ChatStream(update)
        XCTAssertTrue(update.running)
        XCTAssertEqual(try stream.path("/events"), "/sessions/s1/events")
        XCTAssertThrowsError(try update.checked(for: stream, tool: Tool(id: "other", title: "", role: "owner", hasHomeWidget: false)))
        for invalid in ["..", "x?y", "secret/"] {
            let data = Data(raw.replacingOccurrences(of: "s1", with: invalid).utf8)
            XCTAssertThrowsError(try Wire.decode(ChatUpdate.self, from: data).checked())
        }
        let other = Data(raw.replacingOccurrences(of: "s1", with: "s2").utf8)
        XCTAssertThrowsError(try Wire.decode(ChatUpdate.self, from: other).checked(for: stream))
        let current = HomeDocument(body: "{}", homeWidgetRevision: "w", sourceRevision: "s", headSeq: 3, compatible: false)
        let data = try Wire.encode(HomeEdit("draft", over: current))
        let edit = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(edit["expected_source_revision"] as? String, "s")
        XCTAssertEqual(edit["expected_home_widget_revision"] as? String, "w")
        XCTAssertEqual(edit["confirm_source"] as? Bool, false)
    }

    private func update(_ fields: String) throws -> ChatUpdate {
        let raw = #"{"session_id":"s1","stream_id":"8794e520-a651-4784-84d1-251161eeb168","artifact_id":"reading","revision":1,"phase":"working","last_request":"","saved":0,"home_saved":0,"messages":[],"# + fields + "}"
        return try Wire.decode(ChatUpdate.self, from: Data(raw.utf8)).checked()
    }

    func testThemeCardAndOutcomes() throws {
        let open = try update(#""theme":{"id":"t","revision":3}"#)
        XCTAssertTrue(open.waiting)
        XCTAssertNil(open.theme?.look)
        XCTAssertEqual(try update(#""theme":{"id":"t","revision":4,"look":"tide"}"#).theme?.look, "tide")
        XCTAssertFalse(try update(#""omitted":false"#).waiting)

        func summary(_ json: String) throws -> String {
            try Wire.decode(ThemeOutcome.self, from: Data(json.utf8)).summary
        }
        XCTAssertEqual(try summary(#"{"look":"nightshade"}"#), "Theme set to Dusk.")
        XCTAssertEqual(try summary(#"{"look":"library"}"#), "Theme set to follow your gallery.")
        XCTAssertEqual(try summary(#"{"look":"later"}"#), "Theme saved.")
        XCTAssertEqual(try summary(#"{"cancelled":true}"#), "Theme not changed.")
        XCTAssertEqual(try summary(#"{"cancelled":true,"expired":true}"#), "Theme choice closed.")
    }

    func testRequestsNameTheSavedDataAccessShown() throws {
        XCTAssertNil(try update(#""omitted":false"#).privateState, "an older server doesn’t say")
        let open = try update(#""private_state":true"#)
        XCTAssertEqual(open.privateState, true)
        let stream = ChatStream(open)
        XCTAssertEqual(stream.query(savedDataPrivate: true), ["stream_id": stream.stream, "saved_data": "private"])
        XCTAssertEqual(stream.query(savedDataPrivate: false)["saved_data"], "shared")
        XCTAssertNil(stream.query["saved_data"])
    }

    func testQuestionOutcomesDistinguishWhatWasSent() throws {
        func outcome(_ fields: String) throws -> String {
            let raw = #"{"role":"questions","text":"","questions":{"questions":[{"id":"q","question":"Which?"}]"# + fields + "}}"
            let line = try Wire.decode(ChatLine.self, from: Data(raw.utf8))
            return try XCTUnwrap(line.questions).outcome
        }
        XCTAssertEqual(try outcome(#","answers":[{"id":"q","text":"This"}]"#), "Answers sent")
        XCTAssertEqual(try outcome(#","message":"Neither""#), "Replied in chat")
        XCTAssertEqual(try outcome(#","cancelled":true"#), "Questions skipped. No answers were sent.")
        XCTAssertEqual(try outcome(#","cancelled":true,"expired":true"#), "Questions closed. No answers were sent.")
        XCTAssertEqual(try outcome(#","cancelled":true,"blocked":true"#), "Reply not sent.")
        XCTAssertEqual(ChatAnswer(id: "q", selected: ["A", "B"], text: "More").description, "A, B\nMore")
    }

    func testOneQuestionAtATimeSendsOnlyWhatIsShown() throws {
        let raw = #"[{"id":"view","question":"How?","options":[{"label":"Week"},{"label":"List"}]},{"id":"needs","question":"What?","multiSelect":true,"options":[{"label":"Quick"},{"label":"Cheap"}]},{"id":"goal","question":"Why?"}]"#
        let questions = try Wire.decode([ChatQuestion].self, from: Data(raw.utf8))
        var draft = QuestionDraft(questions)
        XCTAssertFalse(draft.answered)
        draft.pick(questions[0].choices[0])
        draft.pick(questions[0].choices[1])
        XCTAssertTrue(draft.answered)
        draft.toggleWriting()
        XCTAssertFalse(draft.showsChoices)
        XCTAssertFalse(draft.answered, "a hidden choice is not an answer")
        draft.text = "  Something else "
        XCTAssertEqual(draft.answers.first?.text, "Something else")
        XCTAssertNil(draft.answers.first?.selected)
        draft.toggleWriting()
        XCTAssertEqual(draft.answers.first?.selected, ["List"])
        XCTAssertNil(draft.answers.first?.text)

        draft.move(1)
        XCTAssertFalse(draft.isLast)
        draft.pick(questions[1].choices[0])
        draft.pick(questions[1].choices[1])
        draft.pick(questions[1].choices[0])
        draft.toggleWriting()
        XCTAssertTrue(draft.showsChoices)
        draft.text = "Under an hour"
        draft.move(1)
        XCTAssertTrue(draft.isLast && draft.isWriting)
        draft.text = "   "
        XCTAssertFalse(draft.answered)
        draft.text = String(repeating: "👩‍🍳", count: 2_667)
        XCTAssertFalse(draft.answered, "the server counts each part of a joined emoji")
        draft.text = String(repeating: "水", count: 8_000)
        XCTAssertTrue(draft.answered)
        draft.text = "To save time"
        draft.move(5)
        XCTAssertEqual(draft.position, 2)
        XCTAssertEqual(draft.answers.map(\.id), ["view", "needs", "goal"])
        XCTAssertEqual(draft.answers[1].selected, ["Cheap"])
        XCTAssertEqual(draft.answers[1].text, "Under an hour")
        draft.move(-9)
        XCTAssertEqual(draft.position, 0)
    }

    func testSettingsChangeSendsOnlyOneField() throws {
        func keys(_ change: SettingsChange) throws -> [String] {
            let value = try JSONSerialization.jsonObject(with: Wire.encode(change)) as? [String: Any]
            return try XCTUnwrap(value).keys.sorted()
        }
        XCTAssertEqual(try keys(SettingsChange(look: "tide")), ["look"])
        XCTAssertEqual(try keys(SettingsChange(agentStatePrivate: false)), ["agent_state_private"])
        XCTAssertEqual(try Origin("https://example.test")?.agentSettings?.absoluteString, "https://example.test/settings#agent")
    }
}
