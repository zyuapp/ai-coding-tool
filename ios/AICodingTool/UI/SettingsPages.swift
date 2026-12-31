import SwiftUI

/// The computer's own settings, each changed there as it is changed here.
struct SettingsPage: View {
    var computer: PhoneConnection
    @Environment(\.palette) private var palette

    var body: some View {
        List {
            if let settings = computer.view.settings {
                Section {
                    SettingSwitch(label: "Notifications", detail: "When a run finishes, fails, or needs you.", on: settings.notifications) { computer.send(.viewSetNotifications(enabled: $0)) }
                    SettingSwitch(label: "Memory Protection", detail: "Stops the thread using the most when the computer runs low on memory.", on: settings.memoryProtection) { computer.send(.viewSetMemoryProtection(enabled: $0)) }
                }
                Section {
                    NavigationLink { AppearancePage(computer: computer) } label: { SettingLink(label: "Appearance", value: settings.family) }.sheetRow()
                    NavigationLink { BrowserSettingsPage(computer: computer) } label: { SettingLink(label: "Browser", value: settings.browserTools ? "On" : "Off") }.sheetRow()
                }
                Section {
                    SettingSwitch(label: "Computer Use", detail: "Agents see and control other apps when you ask. The computer's own permissions are granted there.", on: settings.computerUse) { computer.send(.viewSetComputerUse(enabled: $0)) }
                }
                Section {
                    SettingSwitch(label: "Use My Chrome", detail: "Claude drives the Chrome already open on the computer when you ask for your own browser.", on: settings.chromeBrowser) { computer.send(.viewSetChromeBrowser(enabled: $0)) }
                    SettingSwitch(label: "Compact Idle Threads", detail: "Summarizes a thread over 200K tokens just before Claude's one-hour cache runs out.", on: settings.idleCompaction) { computer.send(.viewSetIdleCompaction(enabled: $0)) }
                } header: {
                    SectionLabel("Claude")
                }
                if settings.dictation.model != "unsupported" {
                    Section { DictationRow(computer: computer, dictation: settings.dictation) }
                }
                Section { reload(settings.reload) }
            }
        }
        .sheetPage("Settings", palette: palette)
    }

    private func reload(_ stands: String) -> some View {
        let busy = stands == "reloading" || stands == "pending"
        let said = switch stands {
        case "reloading": "Reloading…"
        case "pending": "Waits for busy agents to finish."
        case "reloaded": "Reloaded."
        case "failed": "Could not reload. Try again."
        default: "Applies changes made to your engines' own settings."
        }
        return Button { computer.send(.engineReloadSettings()) } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Reload Agent Settings").foregroundStyle(busy ? palette.muted : palette.accent)
                    Text(said).font(.footnote).foregroundStyle(stands == "failed" ? palette.danger : palette.muted)
                }
                Spacer(minLength: 8)
                if busy { Spinner(size: 15) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.target)
        .disabled(busy)
        .sheetRow()
    }
}

/// A row leading to a page of its own, with what stands there now.
private struct SettingLink: View {
    var label: String
    var value: String
    @Environment(\.palette) private var palette

    var body: some View {
        HStack {
            Text(label).foregroundStyle(palette.ink)
            Spacer(minLength: 12)
            Text(value).foregroundStyle(palette.muted).lineLimit(1)
        }
    }
}

/// A switch that shows what was asked for until the computer answers with what it is set to.
private struct SettingSwitch: View {
    var label: String
    var detail: String
    var on: Bool
    var onChange: (Bool) -> Void
    @Environment(\.palette) private var palette
    @State private var asked: Bool?

    var body: some View {
        Toggle(isOn: Binding(get: { asked ?? on }, set: { value in
            asked = value
            onChange(value)
        })) {
            VStack(alignment: .leading, spacing: 2) {
                Text(label).foregroundStyle(palette.ink)
                Text(detail).font(.footnote).foregroundStyle(palette.muted)
            }
        }
        .tint(palette.accent)
        .sheetRow()
        .onChange(of: on) { asked = nil }
        .task(id: asked) {
            guard asked != nil else { return }
            try? await Task.sleep(for: .seconds(4))
            if !Task.isCancelled { asked = nil }
        }
    }
}

/// The computer's speech model: downloaded once, then whatever is said into the phone is written there.
private struct DictationRow: View {
    var computer: PhoneConnection
    var dictation: MobileDictation
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Dictation").foregroundStyle(palette.ink)
                Text(said).font(.footnote).foregroundStyle(dictation.model == "failed" ? palette.danger : palette.muted)
            }
            Spacer(minLength: 8)
            switch dictation.model {
            case "missing", "failed": action(dictation.model == "failed" ? "Try Again" : "Download") { computer.send(.dictationDownload()) }
            case "downloading": action("Cancel") { computer.send(.dictationCancelDownload()) }
            default: Image(systemName: "checkmark").font(.body.weight(.semibold)).foregroundStyle(palette.success).accessibilityLabel("Ready")
            }
        }
        .sheetRow()
    }

    private var said: String {
        switch dictation.model {
        case "ready": "Turns speech into text on the computer."
        case "downloading": dictation.progress.map { "Downloading the speech model, \($0)%." } ?? "Getting the speech model ready."
        case "failed": dictation.message ?? "The download stopped."
        default: "Needs a speech model, downloaded once."
        }
    }

    private func action(_ label: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Text(label)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.accent)
                .padding(.horizontal, 14)
                .frame(height: 32)
                .background(palette.accentChip, in: Capsule())
                .minimumTapTarget()
        }
        .buttonStyle(.target)
    }
}

/// How the computer's window looks. One computer's theme also dresses this phone.
private struct AppearancePage: View {
    var computer: PhoneConnection
    @Environment(\.palette) private var palette
    @Environment(\.phone) private var phone

    private static let modes = [("light", "Light"), ("dark", "Dark"), ("auto", "Auto")]
    /// The sizes the computer takes, in px.
    private static let reading = 12...24
    private static let terminal = 10...22

    var body: some View {
        List {
            if let settings = computer.view.settings {
                let theme = computer.view.theme
                Section {
                    Picker("Light or Dark", selection: Binding(get: { theme.mode }, set: { computer.send(.viewSetThemeMode(mode: $0, systemDark: palette.dark)) })) {
                        ForEach(Self.modes, id: \.0) { Text($0.1).tag($0.0) }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                }
                Section {
                    NavigationLink { ThemesPage(computer: computer) } label: {
                        HStack(spacing: 12) {
                            ThemeSwatch(palette: Palette.all[palette.dark ? theme.dark : theme.light] ?? palette)
                            SettingLink(label: "Theme", value: settings.family)
                        }
                    }
                    .sheetRow()
                } footer: {
                    if phone?.computers.dresser === computer { Text("This phone wears it too.").foregroundStyle(palette.muted) }
                }
                Section {
                    font("Interface Font", settings.uiFonts, chosen: settings.uiFont) { computer.send(.viewSetUiFont(font: $0)) }
                    font("Code Font", settings.monoFonts, chosen: settings.monoFont) { computer.send(.viewSetMonoFont(font: $0)) }
                    size("Conversation Text", settings.readingSize, in: Self.reading) { computer.send(.viewSetReadingSize(size: Double($0))) }
                    size("Terminal Text", settings.terminalSize, in: Self.terminal) { computer.send(.viewSetTerminalSize(size: Double($0))) }
                } header: {
                    SectionLabel("On the Computer")
                }
            }
        }
        .sheetPage("Appearance", palette: palette)
    }

    private func font(_ label: String, _ fonts: [MobileFont], chosen: String, pick: @escaping (String) -> Void) -> some View {
        Picker(label, selection: Binding(get: { chosen }, set: pick)) {
            ForEach(fonts, id: \.id) { Text($0.label).tag($0.id) }
        }
        .foregroundStyle(palette.ink)
        .tint(palette.muted)
        .id(palette.id)
        .sheetRow()
    }

    private func size(_ label: String, _ value: Int, in range: ClosedRange<Int>, set: @escaping (Int) -> Void) -> some View {
        SizeStepper(label: label, value: value, range: range, set: set).sheetRow()
    }
}

/// A size kept on the computer, which steps from the last one asked for while the computer has yet to answer.
private struct SizeStepper: View {
    var label: String
    var value: Int
    var range: ClosedRange<Int>
    var set: (Int) -> Void
    @State private var asked: Int?
    @Environment(\.palette) private var palette

    var body: some View {
        Stepper(value: Binding(get: { asked ?? value }, set: { asked = $0; set($0) }), in: range) {
            HStack {
                Text(label).foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                Text("\(asked ?? value) px").foregroundStyle(palette.muted).monospacedDigit()
            }
        }
        .task(id: asked) {
            guard asked != nil else { return }
            try? await Task.sleep(for: .seconds(2))
            if !Task.isCancelled { asked = nil }
        }
    }
}

/// A theme's own colors in miniature: its accent and words on its ground.
private struct ThemeSwatch: View {
    var palette: Palette

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 7, style: .continuous)
        HStack(spacing: 4) {
            Circle().fill(palette.accent).frame(width: 9, height: 9)
            VStack(alignment: .leading, spacing: 3) {
                Capsule().fill(palette.ink).frame(width: 15, height: 2.5)
                Capsule().fill(palette.muted).frame(width: 10, height: 2.5)
            }
        }
        .frame(width: 42, height: 28)
        .background(palette.canvas, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 1))
        .accessibilityHidden(true)
    }
}

private struct ThemesPage: View {
    var computer: PhoneConnection
    @Environment(\.palette) private var palette
    @State private var query = ""

    var body: some View {
        List {
            if let settings = computer.view.settings {
                let shown = Matching.ranked(settings.themes, query: query) { $0.family }
                if shown.isEmpty { ContentUnavailableView.search(text: query).listRowBackground(Color.clear) }
                ForEach(shown, id: \.family) { theme in
                    let chosen = theme.family == settings.family
                    Button { computer.send(.viewSetThemeFamily(family: theme.family, systemDark: palette.dark)) } label: {
                        HStack(spacing: 12) {
                            ThemeSwatch(palette: Palette.all[palette.dark ? theme.dark : theme.light] ?? palette)
                            Text(theme.family).foregroundStyle(palette.ink)
                            Spacer(minLength: 8)
                            if chosen { Image(systemName: "checkmark").font(.body.weight(.semibold)).foregroundStyle(palette.accent) }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.target)
                    .sheetRow()
                    .accessibilityAddTraits(chosen ? [.isSelected] : [])
                }
            }
        }
        .sheetPage("Theme", palette: palette)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search Themes")
    }
}

/// What agents may do in the computer's browser panel, and the session it keeps.
private struct BrowserSettingsPage: View {
    var computer: PhoneConnection
    @Environment(\.palette) private var palette
    @State private var clearing = false

    var body: some View {
        List {
            if let settings = computer.view.settings {
                Section {
                    SettingSwitch(label: "Browser Tools", detail: "Agents open and read pages in the browser panel.", on: settings.browserTools) { computer.send(.viewSetBrowserTools(enabled: $0)) }
                }
                if !settings.origins.isEmpty {
                    Section {
                        ForEach(settings.origins, id: \.self) { origin in
                            HStack(spacing: 12) {
                                Text(origin).foregroundStyle(palette.ink).lineLimit(1).truncationMode(.middle)
                                Spacer(minLength: 8)
                                Button { computer.send(.browserForgetOrigin(origin: origin)) } label: {
                                    Image(systemName: "xmark").font(.footnote.weight(.semibold)).foregroundStyle(palette.muted).frame(width: 44, height: 44).contentShape(Rectangle())
                                }
                                .buttonStyle(.target)
                                .accessibilityLabel("Stop allowing \(origin)")
                            }
                            .sheetRow()
                        }
                    } header: {
                        SectionLabel("Open Without Asking")
                    }
                }
                Section {
                    Button(role: .destructive) { clearing = true } label: { Text("Clear Browser Data…").foregroundStyle(palette.danger) }.sheetRow()
                } footer: {
                    Text("Importing cookies from another browser is done on the computer.").foregroundStyle(palette.muted)
                }
            }
        }
        .animation(.glide, value: computer.view.settings?.origins)
        .sheetPage("Browser", palette: palette)
        .confirmationDialog("Clear browser data?", isPresented: $clearing, titleVisibility: .visible) {
            Button("Clear Browser Data", role: .destructive) { computer.send(.browserClearData()) }
        } message: {
            Text("Signs the computer's browser panel out of every site and takes back the sites agents open without asking.")
        }
    }
}
