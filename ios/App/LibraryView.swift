import SwiftUI

/// The gallery and artifacts are the web app’s own pages. Native screens cover
/// what only this device can do: widgets, templates for them, and its sign-in.
struct LibraryView: View {
    @Environment(LibrarySession.self) private var session
    let web: WebLibrary

    var body: some View {
        @Bindable var session = session
        @Bindable var web = web
        ZStack {
            Color.paper
            WebPage(view: web.view).opacity(web.phase == .ready ? 1 : 0)
            switch web.phase {
            case .opening: ProgressView("Opening gallery")
            case .failed(let reason): failure(reason)
            case .ready: EmptyView()
            }
        }
        .ignoresSafeArea()
        .task { await web.start() }
        .alert("Jigsmith", isPresented: Binding(
            get: { session.message != nil && web.phase == .ready && session.sheet == nil }, set: { if !$0 { session.message = nil } }
        )) {
            Button("OK") {}
        } message: { Text(session.message ?? "") }
        .sheet(item: $session.sheet) { sheet in
            switch sheet {
            case .homeScreen(let tool):
                if let home = session.home { HomeScreenView(tool: tool, home: home) }
            case .templates:
                if let client = session.client {
                    TemplateList(client: client, library: session) { tool in
                        session.openPage("/artifacts/" + tool.id)
                        session.showHomeScreen(tool.id)
                    }
                }
            case .settings: SettingsView()
            }
        }
        .fullScreenCover(item: $web.popup) { WebPopupView(popup: $0) }
    }

    private func failure(_ reason: String) -> some View {
        ContentUnavailableView {
            Label("Couldn’t open your gallery", systemImage: "wifi.exclamationmark")
                .font(.headline(size: 26)).foregroundStyle(.ink)
        } description: {
            Text(reason).font(.brand()).foregroundStyle(.mutedInk)
        } actions: {
            Button("Try again") { Task { await web.retry() } }.buttonStyle(PrimaryButton())
            Button("Settings") { session.sheet = .settings }.font(.brand()).padding(.top, 8)
        }
    }
}

/// Show the same selection as the live WidgetKit picker, including when
/// the user hides tool names or has two tools with the same title.
struct ApprovedInstallation: View {
    let binding: HomeBinding
    let enrollment: Enrollment
    @Binding var expanded: Bool

    var body: some View {
        let widget = ApprovedWidget(id: enrollment.placementID(for: binding.id))
        let code = Text(verbatim: widget.code).monospaced().speechSpellsOutCharacters()
        VStack(alignment: .leading, spacing: 4) {
            Label("Allowed on this device", systemImage: "checkmark.shield")
                .font(.brand(.body, .semibold))
            Text("\(binding.title) · \(code)")
                .font(.brand(.subheadline)).foregroundStyle(.mutedInk)
                .accessibilityIdentifier("widget-choice")
        }
        DisclosureGroup("Add to Home Screen", isExpanded: $expanded) { InstallationGuide(code: code) }
    }
}

/// How to place, choose and remove a widget. iOS leaves all three to the reader.
struct InstallationGuide: View {
    /// What the widget picker calls the artifact, where there is just one.
    var code: Text?

    var body: some View {
        TitledRow("Add it", "Touch and hold an empty area on the Home Screen. Tap Edit, then Add Widget. Search for Jigsmith and choose a size.")
        if let code {
            TitledRow("Choose the artifact", "Touch and hold the widget, then tap Edit Widget. Tap Artifact and choose \(code). Each copy can show a different artifact.")
        } else {
            TitledRow("Choose the artifact", "Touch and hold the widget, then tap Edit Widget. Tap Artifact and choose the code shown under Allowed on this device. Each copy can show a different artifact.")
        }
        TitledRow("Remove a copy", "Touch and hold it, then tap Remove Widget. Other copies and scheduled refreshes keep working.")
    }
}

struct SettingsView: View {
    @Environment(LibrarySession.self) private var session
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            SheetPage {
                if let client = session.client {
                    Section {
                        if let account = session.account {
                            AccountRow(name: account.name, server: session.accountServer)
                            NavigationLink("Privacy") {
                                PrivacyDetails(account: account, server: session.accountServer)
                            }
                        } else {
                            Text("Reconnect to confirm your account.")
                        }
                        if let origin = try? client.enrollment.api.origin {
                            Link(destination: origin.url.appending(path: "settings")) {
                                LabeledContent("Gallery settings") { Image(systemName: "arrow.up.right") }
                            }
                        }
                    } header: {
                        SheetHeading("Account")
                    } footer: {
                        SheetNote("Theme, agent and account settings open in your browser.")
                    }
                }
                if let home = session.home {
                    Section {
                        Toggle("Hide widget details", isOn: Binding(get: { home.hideDetails }, set: home.setPrivacy))
                        if let warning = home.syncError { Text(warning).font(.brand(.callout)) }
                    } header: {
                        SheetHeading("Home Screen widgets")
                    } footer: {
                        SheetNote("Hides names, data and controls, even when your device is unlocked. iOS can keep the current view until the next reload.")
                    }
                }
                Section {
                    TitledRow("Allow it here", "Open an artifact’s menu, tap Home Screen, then Review access.")
                    InstallationGuide()
                } header: {
                    SheetHeading("Add a widget")
                }
                Section {
                    Button("Sign out", role: .destructive) {
                        Task { await session.signOut() }
                    }
                    .foregroundStyle(.dangerInk)
                } footer: {
                    SheetNote("Signing out deletes local data and disconnects this device’s widgets. If you’re offline, also revoke this device in Settings on the web.")
                }
            }
            .navigationTitle("Settings")
            .toolbar { Button("Done") { dismiss() } }
        }
    }
}

struct AccountRow: View {
    let name: String
    let server: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: name).font(.brand(.body, .semibold))
            if let server {
                Text(verbatim: server).font(.brand(.subheadline)).foregroundStyle(.mutedInk)
            }
        }
        .padding(.vertical, 4)
    }
}

private struct PrivacyDetails: View {
    let account: Account
    let server: String?

    var body: some View {
        SheetPage {
            Section {
                AccountRow(name: account.name, server: server)
                if server != nil {
                    TitledRow("Kept on your server", "Your gallery, saved data, chat history and device access. Ask its operator about data retention, backups and any services it uses.")
                } else {
                    TitledRow("Kept by Jigsmith", "Your gallery, saved data, chat history and device access.")
                }
                Link("Manage account on the web", destination: account.origin.url.appending(path: "settings"))
            } header: {
                SheetHeading("Account")
            } footer: {
                if server != nil {
                    SheetNote("Check the signed-in account in your browser. If your server supports it, use Delete account in Settings on the web. If your server has no accounts, contact its operator.")
                } else {
                    SheetNote("Check which account is signed in on the web. To delete it, go to Settings → Delete account.")
                }
            }
            Section {
                TitledRow("Access and drafts", "Your sign-in stays in Keychain. Drafts and widget data stay in protected files until you sign out. Website sign-in is separate.")
                TitledRow("Locked device", "iOS may show widgets while your device is locked. Turn on Hide widget details in Settings to hide names and data after the next reload.")
            } header: {
                SheetHeading("On this device")
            }
            Section {
                if server != nil {
                    TitledRow("When you use the agent", "Your server may send messages, chat history, artifact contents and saved data to its AI provider. Ask the operator which provider it uses before sharing sensitive information.")
                } else {
                    TitledRow("When you use the agent", "Jigsmith may send messages, chat history, artifact contents and saved data to its AI provider. Check which provider is used before sharing sensitive information.")
                }
                TitledRow("When you use a widget", "Widgets read approved values and send actions to Jigsmith, without an AI model. Schedules can refresh connected data even when no widget is placed.")
            } header: {
                SheetHeading("Agent and widgets")
            }
        }
        .navigationTitle("Privacy")
        .navigationBarTitleDisplayMode(.inline)
    }
}
