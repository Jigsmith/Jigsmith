import SwiftUI

/// Gallery first, then every theme, as in artifact settings on the web.
struct ThemePicker: View {
    @Environment(\.colorScheme) private var scheme
    @ScaledMetric(relativeTo: .footnote) private var tileWidth = 92.0
    let settings: ArtifactSettings
    @Binding var selection: String

    var body: some View {
        // Names stay whole at large text sizes, with two columns on a small phone.
        LazyVGrid(columns: [GridItem(.adaptive(minimum: min(tileWidth, 140)), spacing: 12, alignment: .top)], spacing: 14) {
            if let theme = settings.themes.first(where: { $0.id == settings.galleryLook }) {
                tile(theme, id: ArtifactSettings.gallery, name: String(localized: "Gallery"))
                    .accessibilityValue(theme.name)
            }
            ForEach(settings.themes) { theme in tile(theme, id: theme.id, name: theme.name) }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Theme")
    }

    private func tile(_ theme: ArtifactSettings.Theme, id: String, name: String) -> some View {
        let colors = scheme == .dark ? theme.dark : theme.light
        let selected = selection == id
        return Button { selection = id } label: {
            VStack(spacing: 6) {
                HStack(spacing: 8) {
                    Text(verbatim: "Aa").font(.system(.title3, design: .serif, weight: .semibold))
                        .foregroundStyle(Color(hex: colors.ink))
                    Capsule().fill(Color(hex: colors.accent)).frame(width: 20, height: 8)
                }
                .frame(maxWidth: .infinity, minHeight: 52)
                .background(Color(hex: colors.surface), in: RoundedRectangle(cornerRadius: 12))
                .overlay {
                    RoundedRectangle(cornerRadius: 12)
                        .strokeBorder(selected ? Color.ink : Color.mutedInk.opacity(0.35), lineWidth: selected ? 3 : 1)
                }
                HStack(spacing: 4) {
                    if selected { Image(systemName: "checkmark").font(.caption2.weight(.bold)) }
                    Text(verbatim: name).font(.footnote.weight(selected ? .semibold : .regular))
                }
                .foregroundStyle(.ink)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(name)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("theme-" + id)
    }
}

extension Color {
    /// A server color such as `#1f2a1c`. Anything else is clear.
    init(hex: String) {
        guard hex.count == 7, hex.first == "#", let value = UInt32(hex.dropFirst(), radix: 16) else {
            self = .clear
            return
        }
        self.init(red: Double(value >> 16 & 0xff) / 255, green: Double(value >> 8 & 0xff) / 255, blue: Double(value & 0xff) / 255)
    }
}

/// The agent’s theme card. The choice is made here and saved by the server.
struct ThemeCard: View {
    let model: ChatModel
    let request: ThemeRequest
    @State private var choice: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Choose a theme").font(.headline).accessibilityAddTraits(.isHeader)
            if request.look != nil {
                Text("Your choice is saved. Send it to the agent to continue.").font(.callout)
                Button("Continue") { Task { await model.answer(request, .reconcile) } }
                    .buttonStyle(.borderedProminent).foregroundStyle(.panel)
            } else {
                Text("Pick a theme for this artifact. Gallery follows the theme in your settings.").font(.callout)
                if let settings = model.settings {
                    if !settings.supportsThemes {
                        Text("This artifact doesn’t support themes yet, so your choice won’t show until it does.")
                            .font(.callout)
                    }
                    ThemePicker(settings: settings, selection: Binding(
                        get: { choice ?? settings.look }, set: { choice = $0 }
                    ))
                    Button("Use theme") {
                        Task { await model.answer(request, .choose(choice ?? settings.look)) }
                    }
                    .buttonStyle(.borderedProminent).foregroundStyle(.panel)
                    .accessibilityIdentifier("use-theme")
                } else {
                    Button("Load themes") { Task { await model.loadSettings() } }
                }
                Button("Not now") { Task { await model.answer(request, .cancel) } }
            }
        }
        .padding(16).background(.panel, in: RoundedRectangle(cornerRadius: 16))
        .disabled(model.busy)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Theme choice from the agent")
        .task { if model.settings == nil { await model.loadSettings() } }
    }
}
