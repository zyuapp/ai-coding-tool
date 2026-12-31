import SwiftUI

/// The folders threads start in.
struct ProjectsPage: View {
    var computer: PhoneConnection
    @Environment(\.palette) private var palette
    @State private var adding = false

    var body: some View {
        let projects = computer.view.settings?.projects ?? []
        List {
            if projects.isEmpty { Text("No projects yet.").foregroundStyle(palette.muted).listRowBackground(Color.clear) }
            ForEach(projects, id: \.id) { project in
                NavigationLink { ProjectPage(computer: computer, projectId: project.id) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(project.name).foregroundStyle(palette.ink).lineLimit(1)
                        Text(project.root).font(.footnote).foregroundStyle(palette.muted).lineLimit(1).truncationMode(.head)
                    }
                }
                .sheetRow()
            }
        }
        .animation(.glide, value: projects)
        .sheetPage("Projects", palette: palette)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button { adding = true } label: { Label("Add Project", systemImage: "plus") }
            }
        }
        .sheet(isPresented: $adding) { AddProjectSheet(connection: computer, note: "Threads can start in it once it is added.") { computer.send(.projectAdd(root: $0)) }.environment(\.palette, palette) }
    }
}

/// One folder: what it is called, where it is, and taking it off the list.
struct ProjectPage: View {
    var computer: PhoneConnection
    var projectId: String
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var removing = false

    private var project: MobileProject? { computer.view.settings?.projects.first { $0.id == projectId } }

    var body: some View {
        List {
            if let project {
                Section {
                    NavigationLink {
                        TextPage(title: "Name", text: project.called ?? "", placeholder: folderName(project.root), limit: 80, required: false, name: true) { computer.send(.projectEdit(projectId: projectId, name: $0)) }
                    } label: {
                        row("Name", project.name)
                    }
                    .sheetRow()
                    NavigationLink {
                        FolderPage(computer: computer, project: project)
                    } label: {
                        row("Folder", project.root)
                    }
                    .sheetRow()
                } footer: {
                    Text(project.threads == 1 ? "1 thread" : "\(project.threads) threads").foregroundStyle(palette.muted)
                }
                Section {
                    Button(role: .destructive) { removing = true } label: { Text("Remove Project…").foregroundStyle(palette.danger) }.sheetRow()
                }
            }
        }
        .sheetPage(project?.name ?? "Project", palette: palette)
        .confirmationDialog("Remove \(project?.name ?? "project")?", isPresented: $removing, titleVisibility: .visible) {
            Button(removeLabel, role: .destructive) { computer.send(.projectRemove(projectId: projectId)) }
        } message: {
            Text("The folder and its files stay on the computer.")
        }
        .onChange(of: project == nil) { _, gone in
            if gone { dismiss() }
        }
    }

    private var removeLabel: String {
        switch project?.threads ?? 0 {
        case 0: "Remove"
        case 1: "Remove and Archive 1 Thread"
        case let threads: "Remove and Archive \(threads) Threads"
        }
    }

    private func folderName(_ root: String) -> String { root.split(separator: "/").last.map(String.init) ?? root }

    private func row(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label).foregroundStyle(palette.ink)
            Spacer(minLength: 16)
            Text(value).foregroundStyle(palette.muted).lineLimit(1).truncationMode(.head)
        }
    }
}

/// Points a project at where its folder is now.
private struct FolderPage: View {
    var computer: PhoneConnection
    var project: MobileProject
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var path: String
    @State private var saving = false

    init(computer: PhoneConnection, project: MobileProject) {
        self.computer = computer
        self.project = project
        _path = State(initialValue: project.root)
    }

    var body: some View {
        FolderPicker(connection: computer, path: $path, note: "Its threads work there from now on. Worktrees stay where they are.", onDone: save)
            .sheetPage("Folder", palette: palette)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save", action: save).disabled(saving || FolderPicker.folder(path).map { $0 == project.root } ?? true)
                }
            }
            .closesOnceSaved(project.root, saving: $saving)
    }

    private func save() {
        guard !saving, let folder = FolderPicker.folder(path) else { return }
        guard folder != project.root else { return dismiss() }
        computer.send(.projectEdit(projectId: project.id, root: folder))
        if computer.live { saving = true } else { dismiss() }
    }
}

/// Every checkout the app keeps on the computer, what deleting each would cost, and deleting it.
struct WorktreesPage: View {
    var computer: PhoneConnection
    @Environment(\.palette) private var palette
    @State private var read: MobileWorktrees?
    @State private var problem: String?
    @State private var asked: Ask?

    private enum Ask: Identifiable {
        case one(MobileManagedWorktree), safe([MobileManagedWorktree])

        var id: String {
            switch self {
            case .one(let worktree): worktree.id
            case .safe: "safe"
            }
        }
    }

    var body: some View {
        let kept = read?.worktrees.filter(\.available) ?? []
        let missing = read?.worktrees.filter { !$0.available } ?? []
        let safe = kept.filter { $0.safe && !$0.deleting }
        List {
            if let said = read?.error ?? problem { Text(said).foregroundStyle(palette.danger).listRowBackground(Color.clear) }
            if let notice = read?.notice { Text(notice).font(.footnote).foregroundStyle(palette.inkDim).textSelection(.enabled).sheetRow() }
            if read?.loading ?? (problem == nil), kept.isEmpty, missing.isEmpty {
                Spinner(size: 20).frame(maxWidth: .infinity).listRowBackground(Color.clear)
            } else if kept.isEmpty, missing.isEmpty {
                Text("No worktrees.").foregroundStyle(palette.muted).listRowBackground(Color.clear)
            }
            if !kept.isEmpty {
                Section { ForEach(kept, id: \.id) { row($0) } }
            }
            if !missing.isEmpty {
                Section { ForEach(missing, id: \.id) { row($0) } } header: { SectionLabel("Missing Folders") }
            }
            if !safe.isEmpty {
                Section {
                    Button(role: .destructive) { asked = .safe(safe) } label: { Text("Delete \(safe.count) Safe \(safe.count == 1 ? "Worktree" : "Worktrees")…").foregroundStyle(palette.danger) }.sheetRow()
                } footer: {
                    Text("Nothing uncommitted, and every commit is on the default branch.").foregroundStyle(palette.muted)
                }
            }
        }
        .animation(.glide, value: read)
        .sheetPage("Worktrees", palette: palette)
        .refreshable { computer.send(.worktreeRefresh()) }
        .task(id: computer.live) { await watch() }
        .confirmationDialog(title, isPresented: Binding(get: { asked != nil }, set: { if !$0 { asked = nil } }), titleVisibility: .visible, presenting: asked) { ask in
            switch ask {
            case .one(let worktree): Button(worktree.available ? "Delete Worktree" : "Forget Folder", role: .destructive) { delete(worktree) }
            case .safe(let worktrees): Button("Delete \(worktrees.count) \(worktrees.count == 1 ? "Worktree" : "Worktrees")", role: .destructive) { deleteSafe(worktrees) }
            }
        } message: { ask in
            switch ask {
            case .one(let worktree): Text(cost(worktree))
            case .safe(let worktrees):
                let linked = worktrees.reduce(0) { $0 + $1.threads.count }
                Text("Branches and thread history stay.\(returning(linked)) Git-ignored files are deleted with the folders.")
            }
        }
    }

    private var title: String {
        switch asked {
        case .one(let worktree): worktree.available ? "Delete \(worktree.title)?" : "Forget \(worktree.title)?"
        case .safe(let worktrees): "Delete \(worktrees.count) safe \(worktrees.count == 1 ? "worktree" : "worktrees")?"
        case nil: ""
        }
    }

    private func returning(_ threads: Int) -> String {
        switch threads {
        case 0: ""
        case 1: " Its thread returns to the project folder."
        default: " \(threads) threads return to the project folder."
        }
    }

    private func cost(_ worktree: MobileManagedWorktree) -> String {
        let threads = returning(worktree.threads.count)
        if !worktree.available { return "The folder is already gone. Thread history stays.\(threads)" }
        if !worktree.repository { return "Its repository is unavailable, so every file in the folder is permanently deleted.\(threads)" }
        return "The branch and thread history stay, and uncommitted changes are saved as a commit.\(threads) Git-ignored files are deleted with the folder."
    }

    private func row(_ worktree: MobileManagedWorktree) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(worktree.title).foregroundStyle(palette.ink).lineLimit(1)
                Text([worktree.project, worktree.branch, worktree.threads.isEmpty ? nil : worktree.threads.count == 1 ? "1 thread" : "\(worktree.threads.count) threads"].compactMap { $0 }.joined(separator: " · "))
                    .font(.footnote).foregroundStyle(palette.muted).lineLimit(1)
                Text(worktree.deleting ? "Deleting…" : worktree.safety.label).font(.footnote.weight(.medium)).foregroundStyle(tone(worktree.safety.tone))
            }
            .accessibilityElement(children: .combine)
            .accessibilityHint(worktree.safety.detail)
            Spacer(minLength: 8)
            if worktree.deleting {
                Spinner(size: 15).frame(width: 44)
            } else {
                Button { asked = .one(worktree) } label: {
                    Image(systemName: worktree.available ? "trash" : "xmark").foregroundStyle(worktree.busy ? palette.quiet : worktree.available ? palette.danger : palette.muted).frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(.target)
                .disabled(worktree.busy)
                .accessibilityLabel("\(worktree.available ? "Delete" : "Forget") \(worktree.title)")
                .accessibilityHint(worktree.busy ? "Wait for its threads to finish" : "")
            }
        }
        .sheetRow()
    }

    private func tone(_ tone: String) -> Color {
        switch tone {
        case "safe": palette.success
        case "warning": palette.warning
        default: palette.muted
        }
    }

    private func delete(_ worktree: MobileManagedWorktree) {
        computer.send(.worktreeDelete(worktreeId: worktree.id, missingOnly: worktree.available ? nil : true))
    }

    private func deleteSafe(_ worktrees: [MobileManagedWorktree]) {
        computer.send(.worktreeDeleteSafe(roots: worktrees.map(\.root)))
    }

    /// Has the computer look again, then follows what it finds and what a deletion leaves while the page is open.
    private func watch() async {
        guard computer.live else { return }
        computer.send(.worktreeRefresh())
        while !Task.isCancelled {
            do {
                read = try await computer.query(.worktrees).decode(MobileWorktrees.self)
                problem = nil
            } catch is CancellationError {
                return
            } catch {
                if read == nil { problem = error.localizedDescription }
            }
            try? await Task.sleep(for: .milliseconds(1500))
        }
    }
}
