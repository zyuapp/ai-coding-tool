import SwiftUI

/// A sheet's frame: a title bar over the palette's menu ground. On iOS 26 the system's glass shows
/// through the bar, and a partial sheet floats inset as glass.
struct SheetFrame<Content: View, Actions: ToolbarContent>: View {
    var title: String
    @ViewBuilder var content: Content
    @ToolbarContentBuilder var actions: Actions
    @Environment(\.palette) private var palette

    var body: some View {
        NavigationStack {
            content
                .sheetPage(title, palette: palette)
                .toolbar { actions }
        }
        .tint(palette.accent)
        .presentationDragIndicator(.visible)
        .sheetPresentationGround(palette)
        .environment(\.palette, palette)
    }
}

extension View {
    /// A list laid out as a sheet's page, for the sheet's root and the pages pushed inside it.
    func sheetPage(_ title: String, palette: Palette) -> some View {
        listSectionSpacing(.compact)
            .contentMargins(.top, 8, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .modifier(SheetNotice())
            .sheetGround(palette)
    }

    @ViewBuilder fileprivate func sheetGround(_ palette: Palette) -> some View {
        if #available(iOS 26, *) {
            containerBackground(.clear, for: .navigation)
        } else {
            background(palette.menu.ignoresSafeArea()).toolbarBackground(palette.menu, for: .navigationBar)
        }
    }

    /// The sheet's ground. An open sheet keeps the light or dark it opened in unless it names its own.
    @ViewBuilder func sheetPresentationGround(_ palette: Palette) -> some View {
        if #available(iOS 26, *) {
            preferredColorScheme(palette.scheme)
        } else {
            presentationBackground(palette.menu).preferredColorScheme(palette.scheme)
        }
    }
}

/// The notice strip on a sheet, which covers the screen's own.
private struct SheetNotice: ViewModifier {
    @Environment(\.phone) private var phone

    func body(content: Content) -> some View {
        if let phone { content.notice(phone) } else { content }
    }
}

/// Holds a page open while what it sent is on its way: closed once `value` changes, and free to send again once the computer turns it down or goes quiet.
private struct ClosesOnceSaved<Value: Equatable>: ViewModifier {
    var value: Value
    @Binding var saving: Bool
    @Environment(\.phone) private var phone
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        content
            .onChange(of: value) { if saving { dismiss() } }
            .onChange(of: phone?.notice) { if phone?.notice != nil { saving = false } }
            .task(id: saving) {
                guard saving else { return }
                try? await Task.sleep(for: .seconds(8))
                if !Task.isCancelled { saving = false }
            }
    }
}

extension View {
    func closesOnceSaved(_ value: some Equatable, saving: Binding<Bool>) -> some View { modifier(ClosesOnceSaved(value: value, saving: saving)) }
}

/// The button that puts away a sheet whose choices take effect as they are made: the system's close glyph on iOS 26.
struct SheetClose: ToolbarContent {
    var action: () -> Void

    var body: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            if #available(iOS 26, *) {
                Button(role: .close, action: action).tint(nil)
            } else {
                Button("Done", action: action)
            }
        }
    }
}

/// Cancel and a confirming action, for a sheet whose change waits until it is confirmed.
struct SheetConfirm: ToolbarContent {
    var label: String
    var enabled: Bool
    var onCancel: () -> Void
    var onConfirm: () -> Void
    @Environment(\.palette) private var palette

    var body: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            if #available(iOS 26, *) {
                Button(role: .cancel, action: onCancel).tint(palette.ink)
            } else {
                Button("Cancel", action: onCancel)
            }
        }
        ToolbarItem(placement: .confirmationAction) {
            if #available(iOS 26, *) {
                Button(label, action: onConfirm).buttonStyle(.glassProminent).tint(palette.accent).disabled(!enabled)
            } else {
                Button(label, action: onConfirm).disabled(!enabled)
            }
        }
    }
}

/// A row's background in a sheet: the palette's raised ground, or on iOS 26 a wash of ink that takes the glass's own tone.
struct SheetRowGround: ViewModifier {
    @Environment(\.palette) private var palette

    func body(content: Content) -> some View {
        if #available(iOS 26, *) {
            content.listRowBackground(palette.ink.opacity(palette.dark ? 0.06 : 0.05))
        } else {
            content.listRowBackground(palette.raised)
        }
    }
}

extension View {
    func sheetRow() -> some View { modifier(SheetRowGround()) }
}

extension View {
    /// A search field for lists long enough to need one.
    @ViewBuilder func searchableWhen(_ long: Bool, text: Binding<String>, prompt: String) -> some View {
        if long {
            searchable(text: text, placement: .navigationBarDrawer(displayMode: .always), prompt: Text(prompt))
        } else {
            self
        }
    }
}

/// A sheet section's caption, quieter than the sheet's own title.
struct SectionLabel: View {
    var text: String
    @Environment(\.palette) private var palette

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text).font(.footnote.weight(.semibold)).foregroundStyle(palette.muted).textCase(nil)
    }
}

/// One choice in a sheet: a label over its description, checked when chosen.
struct OptionRow: View {
    var label: String
    var detail: String?
    var symbol: String?
    var selected: Bool
    var disabled = false
    var action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                if let symbol {
                    Image(systemName: symbol)
                        .font(.body.weight(.medium))
                        .frame(width: 26)
                        .foregroundStyle(selected ? palette.accent : palette.muted)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(label).foregroundStyle(palette.ink)
                    if let detail, !detail.isEmpty { Text(detail).font(.footnote).foregroundStyle(palette.muted) }
                }
                Spacer()
                if selected { Image(systemName: "checkmark").font(.body.weight(.semibold)).foregroundStyle(palette.accent) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.target)
        .disabled(disabled && !selected)
        .opacity(disabled && !selected ? 0.5 : 1)
        .sheetRow()
        .accessibilityAddTraits(selected ? [.isSelected] : [])
    }
}

/// Where a new thread starts: which computer first, then a project there or none. With one computer
/// there is nothing to pick first, and the projects are all there is.
struct StartSheet: View {
    var model: PhoneModel
    /// The draft's project, on the computer on screen.
    var selected: String?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var path: [URL] = []

    var body: some View {
        let lines = model.computers.lines
        NavigationStack(path: $path) {
            Group {
                if lines.count > 1 { computers(lines) } else { projects(on: model.connection) }
            }
            .toolbar { SheetClose { dismiss() } }
            .navigationDestination(for: URL.self) { origin in
                if let line = model.computers.line(origin) { projects(on: line) }
            }
        }
        .tint(palette.accent)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .sheetPresentationGround(palette)
    }

    private func computers(_ lines: [PhoneConnection]) -> some View {
        List {
            Section {
                ForEach(lines, id: \.origin) { line in
                    let away = line.threads.reach.label
                    NavigationLink(value: line.origin) {
                        HStack(spacing: 12) {
                            Image(systemName: "desktopcomputer")
                                .font(.body.weight(.medium))
                                .foregroundStyle(line === model.connection ? palette.accent : palette.muted)
                                .frame(width: 26)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(line.name).foregroundStyle(palette.ink).lineLimit(1).truncationMode(.middle)
                                if let said = away ?? (model.computers.twin(line) ? line.computer?.address : nil) { Text(said).font(.footnote).foregroundStyle(palette.muted).lineLimit(1) }
                            }
                            Spacer(minLength: 8)
                            if line === model.connection { Image(systemName: "checkmark").font(.body.weight(.semibold)).foregroundStyle(palette.accent) }
                        }
                    }
                    .disabled(away != nil)
                    .opacity(away == nil ? 1 : 0.5)
                    .sheetRow()
                    .accessibilityAddTraits(line === model.connection ? [.isSelected] : [])
                }
            } header: {
                SectionLabel("Run on")
            }
        }
        .sheetPage("Computer", palette: palette)
    }

    private func projects(on line: PhoneConnection) -> some View {
        StartProjects(line: line, recent: model.recentProjects(on: line), selected: line === model.connection ? .some(selected) : nil, title: model.computers.several ? line.name : "Project") { project in
            dismiss()
            model.pick(project, on: line)
        } onAdd: { folder in
            dismiss()
            model.startIn(folder: folder, on: line)
        }
    }
}

/// One computer's projects to start in: none, those picked lately, then all of them by name.
private struct StartProjects: View {
    var line: PhoneConnection
    var recent: [String]
    /// The draft's project, or nil when the draft is on another computer.
    var selected: String??
    var title: String
    var onPick: (MobileProjectGroup?) -> Void
    var onAdd: (String) -> Void
    @Environment(\.palette) private var palette
    @State private var query = ""
    @State private var adding = false

    var body: some View {
        let wanted = query.trimmingCharacters(in: .whitespaces)
        let all = line.threads.projects.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        let matches = Matching.ranked(all, query: query) { $0.name }
        let lately = wanted.isEmpty ? recent.compactMap { id in all.first { $0.projectId == id } } : []
        List {
            if wanted.isEmpty {
                Section { OptionRow(label: "No project", symbol: "square.stack", selected: selected == .some(nil)) { onPick(nil) } }
            }
            if !lately.isEmpty {
                Section { ForEach(lately, id: \.projectId, content: row) } header: { SectionLabel("Recent") }
            }
            if !matches.isEmpty {
                Section { ForEach(matches, id: \.projectId, content: row) } header: { SectionLabel(wanted.isEmpty ? "All projects" : "Projects") }
            }
            if wanted.isEmpty {
                Section {
                    Button { adding = true } label: { Label("Add project…", systemImage: "folder.badge.plus").foregroundStyle(palette.accent) }.sheetRow()
                }
            } else if matches.isEmpty {
                VStack(spacing: 8) {
                    Text("No project matches “\(wanted)”").foregroundStyle(palette.muted)
                    Button("Clear search") { query = "" }.foregroundStyle(palette.accent)
                }
                .frame(maxWidth: .infinity)
                .listRowBackground(Color.clear)
            }
        }
        .sheetPage(title, palette: palette)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: Text("Search projects"))
        .sheet(isPresented: $adding) {
            AddProjectSheet(connection: line, note: "A thread starts in it once it is added.", onAdd: onAdd).environment(\.palette, palette)
        }
    }

    private func row(_ project: MobileProjectGroup) -> some View {
        OptionRow(label: project.name, symbol: "folder", selected: selected == .some(project.projectId)) { onPick(project) }
    }
}

struct RenameSheet: View {
    var title: String
    var onRename: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var draft: String
    @FocusState private var focused: Bool

    init(title: String, onRename: @escaping (String) -> Void) {
        self.title = title
        self.onRename = onRename
        _draft = State(initialValue: title)
    }

    private var changed: Bool { draft.trimmingCharacters(in: .whitespacesAndNewlines) != title }

    var body: some View {
        SheetFrame(title: "Rename") {
            List {
                Section {
                    TextField("Thread title", text: $draft)
                        .focused($focused)
                        .submitLabel(.done)
                        .onSubmit { if changed { save() } }
                        .onChange(of: draft) { _, next in if next.count > 1_000 { draft = String(next.prefix(1_000)) } }
                        .sheetRow()
                } footer: {
                    Text("An empty name lets the next reply name the thread.").foregroundStyle(palette.muted)
                }
            }
        } actions: {
            SheetConfirm(label: "Save", enabled: changed, onCancel: { dismiss() }, onConfirm: save)
        }
        .presentationDetents([.medium])
        .onAppear { focused = true }
    }

    private func save() {
        onRename(draft.trimmingCharacters(in: .whitespacesAndNewlines))
        dismiss()
    }
}

/// A thread the user has asked to archive, waiting on their confirmation.
struct ArchiveAsk: Identifiable, Equatable {
    var id: String
    var title: String
    var running: Bool
    /// The computer a listed thread is on. Nil for the one open, on the computer on screen.
    var origin: URL?
}

extension View {
    /// The question asked before the user archives a thread, as the desktop asks it.
    func archiveConfirmation(_ ask: Binding<ArchiveAsk?>, restorable: Bool, onArchive: @escaping (ArchiveAsk) -> Void) -> some View {
        confirmationDialog(ask.wrappedValue.map { Format.archiveQuestion($0.title) } ?? "", isPresented: Binding(get: { ask.wrappedValue != nil }, set: { if !$0 { ask.wrappedValue = nil } }), titleVisibility: .visible, presenting: ask.wrappedValue) { asked in
            Button("Archive", role: .destructive) { onArchive(asked) }
        } message: { asked in
            Text(Format.archiveConsequence(running: asked.running, restorable: restorable))
        }
    }
}

/// Where the thread works, and where it could. Moving leaves the files where they are.
struct LocationSheet: View {
    var thread: MobileThreadView
    var onMove: (WorktreeDestination) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette

    var body: some View {
        let locked = !thread.canMove
        SheetFrame(title: "Location") {
            List {
                Section {
                    OptionRow(label: thread.projectName ?? "Project", detail: "The project's own checkout", symbol: "folder", selected: thread.location == .local, disabled: locked) { move(.local) }
                    if case .worktree(let name, let threads) = thread.location {
                        OptionRow(label: name, detail: threads == 1 ? "Removed once this thread leaves" : "\(threads) threads work here", symbol: "folder.badge.gearshape", selected: true) {}
                    }
                    ForEach(thread.worktrees) { choice in
                        OptionRow(label: choice.name, detail: choice.branch ?? "Detached", symbol: "folder.badge.gearshape", selected: false, disabled: locked) { move(.worktree(id: choice.id)) }
                    }
                    OptionRow(label: "New worktree", detail: "A checkout of its own, cut from the project", symbol: "plus", selected: false, disabled: locked) { move(.new) }
                } footer: {
                    Text(locked ? "Wait for the run to finish before moving the thread." : "Existing file changes stay in the old checkout.")
                        .font(.footnote)
                        .foregroundStyle(palette.muted)
                }
            }
        } actions: {
            SheetClose { dismiss() }
        }
        .presentationDetents([.medium, .large])
    }

    private func move(_ destination: WorktreeDestination) {
        if destination == .local, thread.location == .local { return }
        dismiss()
        onMove(destination)
    }
}

/// Where a new thread starts: the project's checkout, one of its own, or one the project already has.
struct StartInSheet: View {
    var draft: MobileDraftView
    var onSetWorktree: (Bool) -> Void
    var onStartIn: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let fresh = draft.worktree && draft.worktreeName == nil
        let local = !draft.worktree && draft.worktreeName == nil
        SheetFrame(title: "Start in") {
            List {
                Section {
                    OptionRow(label: draft.projectName ?? "Project", detail: "The project's own checkout", symbol: "folder", selected: local) { pick { onSetWorktree(false) } }
                    if let name = draft.worktreeName, !draft.worktrees.contains(where: { $0.name == name }) {
                        OptionRow(label: name, symbol: "folder.badge.gearshape", selected: true) {}
                    }
                    ForEach(draft.worktrees) { choice in
                        OptionRow(label: choice.name, detail: choice.branch ?? "Detached", symbol: "folder.badge.gearshape", selected: choice.name == draft.worktreeName) {
                            if choice.name != draft.worktreeName { pick { onStartIn(choice.id) } }
                        }
                    }
                    if draft.canWorktree {
                        OptionRow(label: "New worktree", detail: "A checkout of its own, cut from the project", symbol: "plus", selected: fresh) { pick { onSetWorktree(true) } }
                    }
                }
            }
        } actions: {
            SheetClose { dismiss() }
        }
        .presentationDetents([.medium, .large])
    }

    private func pick(_ action: () -> Void) {
        dismiss()
        action()
    }
}

/// One member's conversation, read from the computer and read again every few seconds while it is on screen.
struct MemberTranscript: View {
    var model: PhoneModel
    var member: MobileMember
    var onOpen: () -> Void
    @Environment(\.palette) private var palette
    @State private var read: MobileThreadRead?
    @State private var step: ToolStep?
    @State private var problem: String?

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let read {
                        if read.omitted > 0 {
                            Text("\(read.omitted) earlier \(read.omitted == 1 ? "message is" : "messages are") only on the computer.").font(.footnote).foregroundStyle(palette.muted)
                        }
                        let blocks = Format.transcriptBlocks(read.messages, omitted: read.omitted)
                        let latest = Format.latestAnswer(blocks)
                        ForEach(blocks) { block in
                            switch block {
                            case .message(let key, let message, let answer): MessageView(message: message, answer: answer && key == latest)
                            // The computer names each call's family, so no engine is needed to read it.
                            case .tools(_, let start, let calls):
                                ToolRunView(engine: "", calls: calls, onOpen: model.state.panels ? { place, title in
                                    step = ToolStep(taskId: member.id, index: start + place, at: calls[place].at, title: title)
                                } : nil)
                            }
                        }
                        if let tail = read.streamingTail { MarkdownView(text: tail) }
                        if read.status == "running" { WorkingLine() }
                    } else {
                        Text(problem ?? "Reading the thread…").foregroundStyle(palette.muted).frame(maxWidth: .infinity)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, Space.page)
                .padding(.vertical, Space.l)
            }
            .environment(\.pictureSource, PictureSource(taskId: member.id, store: model.pictures, connection: model.connection))
            .threadLinks(model, taskId: member.id)
            .hardTopEdge()
            .defaultScrollAnchor(.top, for: .alignment)
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .onChange(of: read?.messages.count) { _, _ in reader.scrollTo("end", anchor: .bottom) }
        }
        .sheet(item: $step) { step in
            ToolStepSheet(step: step, connection: model.connection).environment(\.palette, palette)
        }
        .background(palette.menu)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    Text(read?.title ?? member.title).font(.headline).foregroundStyle(palette.ink).lineLimit(1)
                    Text(Format.statusLabel(read?.status ?? member.status) ?? "Idle").font(.caption).foregroundStyle(palette.muted)
                }
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
            }
        }
        .bottomBar {
            Button(action: onOpen) {
                ActionLabel(title: "Open to Reply", symbol: "arrow.up.forward")
            }
            .buttonStyle(.press)
            .padding(.horizontal, Space.l)
            .padding(.bottom, 8)
            .accessibilityHint("Opens this thread to talk to it")
        }
        .task {
            while !Task.isCancelled {
                do {
                    read = try await model.connection.query(.thread(taskId: member.id)).decode(MobileThreadRead.self)
                    problem = nil
                } catch {
                    problem = error.localizedDescription
                }
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }
}

/// A folder on the computer opened as a project, found by typing its path as the desktop's own add
/// dialog does: each keystroke lists the folders that path could go on to.
struct AddProjectSheet: View {
    var connection: PhoneConnection
    /// What adding it comes to.
    var note: String
    var onAdd: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var path = "~/"

    var body: some View {
        SheetFrame(title: "Add project") {
            FolderPicker(connection: connection, path: $path, note: note, onDone: add)
        } actions: {
            SheetConfirm(label: "Add", enabled: FolderPicker.folder(path) != nil, onCancel: { dismiss() }, onConfirm: add)
        }
        .presentationDetents([.large])
    }

    private func add() {
        guard let folder = FolderPicker.folder(path) else { return }
        dismiss()
        onAdd(folder)
    }
}

/// A folder on the computer, typed or walked to through the ones its path leads to.
struct FolderPicker: View {
    var connection: PhoneConnection
    @Binding var path: String
    var note: String
    var onDone: () -> Void
    @Environment(\.palette) private var palette
    @State private var folders: [String] = []
    @State private var problem: String?
    @FocusState private var focused: Bool

    /// The folder `path` names, or nil while it names only the home folder or nothing.
    static func folder(_ path: String) -> String? {
        let root = path.trimmingCharacters(in: .whitespaces)
        let folder = root.hasSuffix("/") && root.count > 1 ? String(root.dropLast()) : root
        return folder.isEmpty || folder == "~" ? nil : folder
    }

    var body: some View {
        List {
            Section {
                TextField("Folder on your computer", text: $path)
                    .font(.body.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .submitLabel(.done)
                    .focused($focused)
                    .onSubmit(onDone)
                    .sheetRow()
                    .accessibilityLabel("Folder path")
            } footer: {
                Text(problem ?? note).foregroundStyle(problem == nil ? palette.muted : palette.danger)
            }
            if !folders.isEmpty {
                Section {
                    ForEach(folders, id: \.self) { folder in
                        Button { path = folder.hasSuffix("/") ? folder : folder + "/" } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "folder").foregroundStyle(palette.muted)
                                Text(folder.hasSuffix("/") ? String(folder.dropLast()) : folder).font(.callout.monospaced()).foregroundStyle(palette.ink).lineLimit(1).truncationMode(.head)
                                Spacer()
                                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(palette.quiet)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.target)
                        .sheetRow()
                    }
                } header: {
                    SectionLabel("Folders")
                }
            }
        }
        .onAppear { focused = true }
        .task(id: path) { await list() }
    }

    private func list() async {
        try? await Task.sleep(for: .milliseconds(150))
        let root = path.trimmingCharacters(in: .whitespaces)
        guard !Task.isCancelled, !root.isEmpty else { return }
        do {
            let answer = try await connection.query(.directories(prefix: root))
            guard !Task.isCancelled else { return }
            folders = (try? answer.decode([String].self)) ?? []
            problem = nil
        } catch {
            guard !Task.isCancelled else { return }
            folders = []
            problem = error.localizedDescription
        }
    }
}
