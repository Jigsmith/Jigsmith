import SwiftUI

struct ArtifactSettingsView: View {
    @State private var model: SettingsModel

    init(tool: Tool, client: DeviceClient, library: LibrarySession) {
        _model = State(initialValue: SettingsModel(tool, client: client, library: library))
    }

    var body: some View {
        List {
            if let problem = model.problem {
                Section {
                    Text(verbatim: problem).font(.callout)
                    Button("Try again") { Task { await model.load() } }
                }
            }
            if let settings = model.settings {
                Section {
                    ThemePicker(settings: settings, selection: Binding(
                        get: { settings.look }, set: { look in Task { await model.choose(look) } }
                    ))
                } header: {
                    Text("Theme for this artifact")
                } footer: {
                    if settings.supportsThemes {
                        Text("Shared and downloaded copies use this theme too.")
                    } else {
                        Text("This artifact doesn’t support themes yet, so your choice won’t show until it does.")
                    }
                }
                Section {
                    Picker("Saved data", selection: Binding(
                        get: { settings.agentStatePrivate }, set: { value in Task { await model.keepPrivate(value) } }
                    )) {
                        Text("Allowed").tag(false)
                        Text("Private").tag(true)
                    }
                    .accessibilityIdentifier("agent-saved-data")
                } header: {
                    Text("Agents")
                } footer: {
                    Text("Private stops agents from reading or changing this data. They can still change the code. On the web, you can allow access for one conversation in Modify.")
                }
            } else if model.problem == nil {
                ProgressView("Loading settings")
            }
        }
        .disabled(model.working)
        .navigationTitle("Artifact settings")
        .navigationBarTitleDisplayMode(.inline)
        .scrollContentBackground(.hidden).background(.paper)
        .task { await model.load() }
        .refreshable { await model.load() }
    }
}
