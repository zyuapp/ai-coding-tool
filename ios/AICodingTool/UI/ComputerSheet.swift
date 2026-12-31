import SwiftUI

/// Every computer the phone is paired with, whose Home the list shows, and pairing another. An only
/// computer is laid open here; several each have a page.
struct ComputersSheet: View {
    var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var path: [Page] = []
    @State private var forgetting: PhoneConnection?

    enum Page: Hashable { case pairing, computer(URL) }

    var body: some View {
        let lines = model.computers.lines
        NavigationStack(path: $path) {
            List {
                if lines.count == 1 {
                    ComputerSections(computer: lines[0])
                } else {
                    Section { ForEach(lines, id: \.origin) { row($0).sheetRow() } }
                }
                if !lines.isEmpty { homeSection(lines) }
                Section {
                    Button { path.append(.pairing) } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "plus").font(.subheadline.weight(.semibold)).frame(width: 24)
                            Text("Pair a Computer")
                        }
                        .foregroundStyle(palette.accent)
                    }
                    .sheetRow()
                }
                if lines.count == 1 { ForgetSection(computer: lines[0]) { forgetting = lines[0] } }
            }
            .sheetPage("Computers", palette: palette)
            .toolbar { SheetClose { dismiss() } }
            .navigationDestination(for: Page.self) { page in
                switch page {
                case .pairing:
                    GateView(model: model)
                        .navigationBarTitleDisplayMode(.inline)
                        .onDisappear { model.computers.cancelPairing() }
                case .computer(let origin):
                    if let line = model.computers.line(origin) {
                        List {
                            ComputerSections(computer: line)
                            ForgetSection(computer: line) { forgetting = line }
                        }
                        .sheetPage(line.name, palette: palette)
                    }
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .sheetPresentationGround(palette)
        .onChange(of: lines.map(\.origin)) { was, now in
            if now.count > was.count { path = [] }
            if now.isEmpty { dismiss() }
        }
        .confirmationDialog(forgetting.map { "Forget \($0.name)?" } ?? "", isPresented: Binding(get: { forgetting != nil }, set: { if !$0 { forgetting = nil } }), titleVisibility: .visible) {
            Button("Forget", role: .destructive) {
                guard let computer = forgetting else { return }
                path = []
                model.computers.forget(computer)
            }
        } message: {
            Text("This phone stops connecting to it. Remove the phone from that computer's Settings › Devices too.")
        }
    }

    /// One of several computers: how it stands and whether it offers an update. A swipe forgets it.
    private func row(_ line: PhoneConnection) -> some View {
        NavigationLink(value: Page.computer(line.origin ?? URL(string: "about:blank")!)) {
            HStack(spacing: 12) {
                Image(systemName: "desktopcomputer").font(.body.weight(.medium)).foregroundStyle(palette.muted).frame(width: 26)
                VStack(alignment: .leading, spacing: 2) {
                    Text(line.name).foregroundStyle(palette.ink).lineLimit(1).truncationMode(.middle)
                    Text([line.restarting ? "Restarting" : line.threads.reach.label ?? "Connected", model.computers.twin(line) ? line.computer?.address : nil].compactMap { $0 }.joined(separator: " · "))
                        .font(.footnote)
                        .foregroundStyle(palette.muted)
                        .lineLimit(1)
                }
                Spacer(minLength: 8)
                if line.live, line.view.updateOffered {
                    Circle().fill(palette.accent).frame(width: 7, height: 7).accessibilityLabel("Update available")
                }
            }
        }
        .swipeActions {
            Button("Forget") { forgetting = line }.tint(palette.danger)
        }
    }

    private func homeSection(_ lines: [PhoneConnection]) -> some View {
        Section {
            Picker("Home", selection: Binding(get: { model.computers.home?.origin }, set: { model.computers.homeOrigin = $0 })) {
                Text("Off").tag(URL?.none)
                ForEach(lines, id: \.origin) { Text($0.name).tag($0.origin) }
            }
            .foregroundStyle(palette.ink)
            .tint(palette.muted)
            .id(palette.id)
            .sheetRow()
        } footer: {
            Text("The computer whose Home sits above your threads.").foregroundStyle(palette.muted)
        }
    }
}

/// One computer: how it stands, its software and usage, and its own settings, projects and worktrees.
private struct ComputerSections: View {
    var computer: PhoneConnection
    @Environment(\.palette) private var palette

    var body: some View {
        Section { identity.sheetRow() }
            .onAppear {
                computer.checkForUpdates()
                computer.readUsage(within: 15 * 60)
            }
        software
        if computer.live, let usage = computer.view.usage {
            Section {
                NavigationLink {
                    UsageList(computer: computer).sheetPage("Usage", palette: palette)
                } label: {
                    HStack {
                        Text("Usage").foregroundStyle(palette.ink)
                        Spacer(minLength: 12)
                        if let summary = usage.summary { Text(summary).font(.subheadline).foregroundStyle(palette.muted).lineLimit(1) }
                    }
                }
                .sheetRow()
            }
        }
        if computer.live, let settings = computer.view.settings {
            Section {
                NavigationLink { SettingsPage(computer: computer) } label: { Text("Settings").foregroundStyle(palette.ink) }.sheetRow()
                NavigationLink { ProjectsPage(computer: computer) } label: {
                    LabeledContent { Text("\(settings.projects.count)").foregroundStyle(palette.muted) } label: { Text("Projects").foregroundStyle(palette.ink) }
                }
                .sheetRow()
                NavigationLink { WorktreesPage(computer: computer) } label: { Text("Worktrees").foregroundStyle(palette.ink) }.sheetRow()
            }
        }
    }

    private var identity: some View {
        let live = computer.live && !computer.restarting
        return HStack(spacing: 14) {
            Image(systemName: "desktopcomputer")
                .font(.system(size: 20, weight: .medium))
                .foregroundStyle(palette.ink)
                .frame(width: 44, height: 44)
                .background(palette.ink.opacity(0.08), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            VStack(alignment: .leading, spacing: 3) {
                Text(computer.name)
                    .font(.headline)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                HStack(spacing: 6) {
                    if live {
                        Circle().fill(palette.success).frame(width: 7, height: 7)
                    } else if computer.state.connection != .offline {
                        Spinner(size: 11)
                    }
                    Text(computer.restarting ? "Restarting" : live ? "Connected" : computer.state.connection.label)
                }
                .font(.footnote)
                .foregroundStyle(palette.muted)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var software: some View {
        Section {
            if !computer.live {
                Text("Connect to the computer to manage it.").foregroundStyle(palette.muted).sheetRow()
            } else if let upkeep = computer.view.upkeep, !upkeep.isEmpty {
                ForEach(upkeep) { SoftwareRow(computer: computer, item: $0).sheetRow() }
            } else {
                Text("Checking…").foregroundStyle(palette.muted).sheetRow()
            }
        } header: {
            SectionLabel("Software")
        }
    }
}

private struct ForgetSection: View {
    var computer: PhoneConnection
    var onForget: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Section {
            Button(role: .destructive, action: onForget) {
                Text("Forget \(computer.name)…").foregroundStyle(palette.danger).lineLimit(1).truncationMode(.middle)
            }
            .sheetRow()
        }
    }
}

/// The app or an engine: its version when it is current, otherwise where it stands and the one step it offers.
private struct SoftwareRow: View {
    var computer: PhoneConnection
    var item: MobileUpkeepItem
    @Environment(\.palette) private var palette

    /// Current and asking nothing, so the version alone says it.
    private var settled: Bool { item.state.tone == "quiet" && item.version != nil && item.action == nil }

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(item.label).foregroundStyle(palette.ink)
                if !settled {
                    Text(item.state.text).font(.footnote).foregroundStyle(item.state.tone == "error" ? palette.danger : palette.muted)
                }
            }
            Spacer(minLength: 8)
            if let action = item.action {
                let primary = action.label == "Update"
                Button { computer.send(action.command) } label: {
                    Text(action.label)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(primary ? palette.accent : palette.inkDim)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                        .background(primary ? palette.accent.opacity(0.14) : palette.ink.opacity(0.08), in: Capsule())
                }
                .buttonStyle(.target)
                .accessibilityLabel("\(action.label) \(item.label)")
            } else if item.state.tone == "progress" {
                Spinner(size: 16)
            } else if settled, let version = item.version {
                Text(version).font(.subheadline.monospacedDigit()).foregroundStyle(palette.muted)
            }
        }
        .padding(.vertical, settled ? 0 : 2)
        .accessibilityElement(children: .contain)
    }
}
