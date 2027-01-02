import Foundation

struct Starter: Decodable, Identifiable, Sendable {
    let kind: String
    let title: String
    let summary: String
    let goal: Int?
    let styles: [String]
    let body: String
    var id: String { kind }

    static func styleName(_ value: String) -> String {
        switch value {
        case "bar": String(localized: "Bar")
        case "line": String(localized: "Line")
        case "ring": String(localized: "Ring")
        default: value
        }
    }
}

struct StarterOptions: Encodable, Sendable {
    let kind: String
    var title: String
    var goal: Int?
    var style: String?

    init(_ design: Starter) {
        kind = design.kind
        title = design.title
        goal = design.goal
        style = design.styles.first
    }
}

extension Tool {
    var owned: Bool { role == "owner" }
}

extension DeviceClient {
    func designs() async throws -> [Starter] {
        struct Response: Decodable { let templates: [Starter] }
        let response: Response = try await request("/templates", limit: 1024 * 1024)
        return response.templates
    }

    func create(_ options: StarterOptions) async throws -> Tool {
        struct Response: Decodable { let tool: Tool }
        let response: Response = try await request("/templates", method: "POST", body: Wire.encode(options))
        guard response.tool.owned, response.tool.hasHomeWidget, Origin.isIdentifier(response.tool.id)
        else { throw MobileError.incompatible }
        return response.tool
    }
}
