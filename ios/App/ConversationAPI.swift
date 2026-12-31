import Foundation

struct ChatLine: Decodable, Sendable {
    let role: String
    let text: String
    let failed: Bool?
    /// A check that returned no report.
    let unavailable: Bool?
    /// How many pictures the person attached.
    let images: Int?
    let questions: AskedQuestions?
    let theme: ThemeOutcome?

    struct AskedQuestions: Decodable, Sendable {
        let questions: [ChatQuestion]
        let answers: [ChatAnswer]?
        let message: String?
        let cancelled: Bool?
        let expired: Bool?
        let blocked: Bool?

        var outcome: String {
            if blocked == true { return String(localized: "Reply not sent.") }
            if expired == true { return String(localized: "Questions closed. No answers were sent.") }
            if cancelled == true { return String(localized: "Questions skipped. No answers were sent.") }
            if message?.isEmpty == false { return String(localized: "Replied in chat") }
            return String(localized: "Answers sent")
        }
    }
}

struct ChatQuestion: Decodable, Sendable, Identifiable {
    struct Option: Decodable, Sendable {
        let label: String
        let description: String?
    }

    let id: String
    let question: String
    let options: [Option]?
    let multiSelect: Bool?
    var choices: [Option] { options ?? [] }
}

struct ChatAnswer: Codable, Sendable {
    let id: String
    var selected: [String]?
    var text: String?

    var description: String {
        let choices = (selected ?? []).joined(separator: ", ")
        return [choices, text ?? ""].filter { !$0.isEmpty }.joined(separator: "\n")
    }
}

struct Questions: Decodable, Sendable, Identifiable {
    let id: String
    let revision: UInt64
    let questions: [ChatQuestion]
}

/// An open theme card. `look` is set once the choice is saved but the agent
/// hasn’t received it.
struct ThemeRequest: Decodable, Sendable, Identifiable {
    enum Action: Sendable {
        case choose(String), cancel, reconcile
    }

    let id: String
    let revision: UInt64
    let look: String?
}

struct ChatUpdate: Decodable, Sendable {
    let sessionId: String
    let streamId: String
    let artifactId: String
    let revision: UInt64
    let phase: String
    let lastRequest: String
    let saved: UInt64
    let homeSaved: UInt64
    let messages: [ChatLine]
    let partial: String?
    let pending: Questions?
    let theme: ThemeRequest?
    let omitted: Bool?
    /// Whether the agent is kept from saved data. Older servers don’t say.
    let privateState: Bool?
    /// The agent can’t go on until the person responds to a card.
    var waiting: Bool { pending != nil || theme != nil }
    var running: Bool { ["working", "sending"].contains(phase) || waiting }

    var notice: String? {
        switch phase {
        case "failed": String(localized: "The agent couldn’t finish. Check what was saved before trying again.")
        case "blocked": String(localized: "This request is blocked by the usage policy. Try a different description.")
        case "stopped": String(localized: "Stopped. Saved changes remain available in history.")
        case "allowance": String(localized: "The agent has reached its limit. Check Usage in Jigsmith.")
        default: nil
        }
    }

    func checked(for stream: ChatStream? = nil, tool: Tool? = nil) throws -> Self {
        guard Origin.isIdentifier(sessionId), UUID(uuidString: streamId) != nil,
              artifactId.isEmpty || Origin.isIdentifier(artifactId),
              tool == nil || artifactId == tool?.id,
              stream == nil || ChatStream(self) == stream,
              ["ready", "working", "sending", "stopped", "blocked", "allowance", "failed"].contains(phase),
              revision > 0, messages.count <= 64,
              pending.map({ (1...4).contains($0.questions.count) }) ?? true
        else { throw MobileError.incompatible }
        return self
    }
}

struct ChatStream: Codable, Equatable, Sendable {
    let session: String
    let stream: String

    init(_ update: ChatUpdate) {
        session = update.sessionId
        stream = update.streamId
    }

    func path(_ suffix: String) throws -> String {
        guard Origin.isIdentifier(session), UUID(uuidString: stream) != nil else { throw MobileError.incompatible }
        return "/sessions/" + session + suffix
    }

    var query: [String: String] { ["stream_id": stream] }

    /// For a request that continues the agent. The server refuses it if the
    /// saved-data setting is no longer the one the person saw.
    func query(savedDataPrivate: Bool) -> [String: String] {
        query.merging(["saved_data": savedDataPrivate ? "private" : "shared"]) { $1 }
    }
}

struct ChatRequest: Codable, Sendable {
    let requestId: String
    let message: String
    let timeZone: String

    init(message: String) {
        requestId = UUID().uuidString.lowercased()
        self.message = message
        timeZone = TimeZone.current.identifier
    }
}

enum AgentStatus: String, Decodable, Sendable {
    case ready, unavailable, configuration, allowance
    var detail: String? {
        switch self {
        case .ready: nil
        case .configuration: String(localized: "Add an agent key in Settings on the web to use chat.")
        case .allowance: String(localized: "Your agent allowance is used up. Check Usage in Jigsmith to see when it resets.")
        case .unavailable: String(localized: "The agent isn’t enabled.")
        }
    }
}

/// Only foreground app targets compile the chat client. A reconnect is a
/// read of a bounded snapshot with a monotonic revision and never a prompt.
extension DeviceClient {
    func chatStatus() async throws -> AgentStatus {
        struct Response: Decodable { let status: AgentStatus }
        let response: Response = try await request("/agent")
        return response.status
    }

    func begin(_ tool: Tool?, continuing conversation: Conversation?) async throws -> ChatUpdate {
        var body = [String: String]()
        if let tool {
            guard tool.owned else { throw MobileError.denied }
            body["artifact_id"] = tool.id
        }
        if let conversation { body["resume_session_id"] = conversation.id }
        // Naming the cards this version can show keeps the agent from waiting
        // on one it can’t. Servers that predate them ignore the query.
        let update: ChatUpdate = try await request("/sessions", method: "POST", body: Wire.encode(body),
            query: ["cards": "theme"], limit: 1024 * 1024)
        return try update.checked(for: nil, tool: tool)
    }

    func updates(_ stream: ChatStream, after revision: UInt64) async throws -> ChatUpdate {
        var query = stream.query
        query["since"] = String(revision)
        let update: ChatUpdate = try await request(stream.path("/events"), query: query, limit: 1024 * 1024)
        return try update.checked(for: stream)
    }

    func submit(_ message: ChatRequest, to stream: ChatStream, savedDataPrivate: Bool) async throws {
        struct Response: Decodable { let accepted: Bool }
        let response: Response = try await request(stream.path("/prompt"), method: "POST",
            body: Wire.encode(message), query: stream.query(savedDataPrivate: savedDataPrivate), timeout: 18)
        guard response.accepted else { throw MobileError.uncertain }
    }

    func respond(_ prompt: Questions, in stream: ChatStream, savedDataPrivate: Bool,
                 answers: [ChatAnswer]?, message: String?) async throws {
        struct Reply: Encodable {
            let id: String
            let revision: UInt64
            let action: String
            let answers: [ChatAnswer]?
            let message: String?
        }
        let action = answers != nil ? "answer" : message != nil ? "message" : "skip"
        let reply = Reply(id: prompt.id, revision: prompt.revision, action: action, answers: answers, message: message)
        let _: EmptyResponse = try await request(stream.path("/answer"), method: "POST",
            body: Wire.encode(reply), query: stream.query(savedDataPrivate: savedDataPrivate))
    }

    func respond(_ card: ThemeRequest, in stream: ChatStream, savedDataPrivate: Bool,
                 action: ThemeRequest.Action) async throws {
        struct Reply: Encodable {
            let id: String
            let revision: UInt64
            var action: String
            var look = ""
        }
        var reply = Reply(id: card.id, revision: card.revision, action: "cancel")
        switch action {
        case .choose(let look): (reply.action, reply.look) = ("choose", look)
        case .reconcile: reply.action = "reconcile"
        case .cancel: break
        }
        let _: EmptyResponse = try await request(stream.path("/theme"), method: "POST",
            body: Wire.encode(reply), query: stream.query(savedDataPrivate: savedDataPrivate))
    }

    func stop(_ stream: ChatStream, close: Bool = false) async throws {
        let _: EmptyResponse = try await request(stream.path(close ? "" : "/abort"),
            method: close ? "DELETE" : "POST", query: stream.query)
    }
}
