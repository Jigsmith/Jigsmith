import Foundation
import Observation

/// What an owner can change about an artifact here. The server supplies the
/// themes, so a new one needs no app update.
struct ArtifactSettings: Decodable, Sendable {
    struct Theme: Decodable, Sendable, Identifiable {
        struct Colors: Decodable, Sendable {
            let surface: String
            let ink: String
            let accent: String
        }

        let id: String
        let name: String
        let light: Colors
        let dark: Colors
    }

    /// The choice to follow the gallery’s theme instead of naming one.
    static let gallery = "library"

    let look: String
    let galleryLook: String
    let supportsThemes: Bool
    let themes: [Theme]
    let agentStatePrivate: Bool
}

struct SettingsChange: Encodable, Sendable {
    var look: String?
    var agentStatePrivate: Bool?
}

/// What came of a theme card, in a live chat or in History.
struct ThemeOutcome: Decodable, Sendable {
    let look: String?
    let cancelled: Bool?
    let expired: Bool?

    private static let names = [
        "folio": "Folio", "studio": "Studio", "grove": "Grove", "tide": "Tide",
        "kiln": "Kiln", "iris": "Iris", "nightshade": String(localized: "Dusk")
    ]

    var summary: String {
        if let look, !look.isEmpty {
            if look == ArtifactSettings.gallery { return String(localized: "Theme set to follow your gallery.") }
            guard let name = Self.names[look] else { return String(localized: "Theme saved.") }
            return String(localized: "Theme set to \(name).")
        }
        if cancelled == true && expired != true { return String(localized: "Theme not changed.") }
        return String(localized: "Theme choice closed.")
    }
}

extension DeviceClient {
    func settings(_ tool: Tool) async throws -> ArtifactSettings {
        try await request(tool.path("settings"))
    }

    func change(_ tool: Tool, settings change: SettingsChange) async throws -> ArtifactSettings {
        try await request(tool.path("settings"), method: "PATCH", body: Wire.encode(change))
    }
}

@Observable @MainActor
final class SettingsModel {
    let tool: Tool
    private let client: DeviceClient
    private let library: LibrarySession
    private(set) var settings: ArtifactSettings?
    private(set) var problem: String?
    private(set) var working = false

    init(_ tool: Tool, client: DeviceClient, library: LibrarySession) {
        self.tool = tool
        self.client = client
        self.library = library
    }

    func load() async {
        await run { try await self.client.settings(self.tool) }
    }

    func choose(_ look: String) async {
        guard look != settings?.look else { return }
        await run { try await self.client.change(self.tool, settings: SettingsChange(look: look)) }
    }

    func keepPrivate(_ value: Bool) async {
        guard value != settings?.agentStatePrivate else { return }
        await run { try await self.client.change(self.tool, settings: SettingsChange(agentStatePrivate: value)) }
    }

    private func run(_ body: () async throws -> ArtifactSettings) async {
        guard !working else { return }
        working = true
        defer { working = false }
        problem = nil
        do { settings = try await body() }
        catch is CancellationError {}
        catch MobileError.missing {
            problem = String(localized: "These settings aren’t available. The artifact may have been deleted, or the server may need an update.")
        } catch {
            library.handleExpiration(error, from: client)
            problem = error.localizedDescription
        }
    }
}
