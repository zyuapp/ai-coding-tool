import SwiftUI

/// The thread's changes, read from the computer on demand and held only while this screen is up.
/// Nothing here moves the desktop's own review: the comparison is the phone's to pick.
struct ChangesScreen: View {
    var model: PhoneModel
    @Environment(\.palette) private var palette
    @Environment(\.displayScale) private var displayScale
    @State private var summary: Summary = .reading
    @State private var open: Set<String> = []
    @State private var patches: [String: Patch] = [:]
    @State private var reads = 0
    /// The comparison on screen, whose open files stay open when it is read again.
    @State private var read: String?
    @State private var pick: DiffPick?
    @State private var note = ""
    /// The comment being rewritten, whose lines are the ones picked.
    @State private var editing: String?
    /// The thread the picked lines are in.
    @State private var picking: String?
    @State private var discarding = false
    @State private var side: Side?
    @State private var file: FileReference?
    @State private var tops = Tops()
    @AppStorage(WrapLines.key) private var wrap = true
    @AppStorage("review.spacing") private var spacing = false

    enum Mode: Hashable { case uncommitted, branch }

    /// An end of a branch comparison, being picked.
    private enum Side: String, Identifiable {
        case compare, base
        var id: String { rawValue }
    }

    /// Where each open file's lines start on screen, as last seen.
    private final class Tops { var y: [String: CGFloat] = [:] }

    enum Summary: Equatable {
        case reading
        case read(DiffSummaryResult)
        case failed(String)
    }

    enum Patch: Equatable {
        case reading
        case rows([DiffRow])
        case tooLarge
        case failed(String)
    }

    private var thread: MobileThreadView? { model.view.thread }

    private var review: Review { thread.flatMap { model.reviews[$0.id] } ?? Review() }
    private var range: DiffRange { review.range }
    private var branches: DiffRange { review.branches ?? thread?.branchRange ?? .branches(base: "HEAD", compare: nil) }
    private var comments: [Annotation] {
        guard let thread else { return [] }
        return (model.quotes[thread.id] ?? []).filter { if case .diff = $0.anchor { true } else { false } }
    }

    private func change(_ change: (inout Review) -> Void) {
        if let thread { model.review(thread.id, change) }
    }

    private func compare(_ range: DiffRange) {
        keep()
        change { $0.range = range }
    }

    /// The comments made in this comparison, by file.
    private var placed: [String: [Annotation]] {
        Dictionary(grouping: comments.filter { if case .diff(range.key, _, _, _, _) = $0.anchor { true } else { false } }) { DiffPick($0)?.path ?? "" }
    }

    var body: some View {
        Group {
            if let thread {
                content(thread)
            } else {
                Color.clear
            }
        }
        .screenBackground(palette)
        .notice(model)
        .navigationTitle("Changes")
        .navigationBarTitleDisplayMode(.inline)
        .barSubtitle([thread?.title, model.state.connection != .live ? model.state.connection.label : nil].compactMap { $0 }.joined(separator: " · "))
        .toolbar {
            if #unavailable(iOS 26) {
                LegacyBarTitle(title: "Changes", subtitle: thread?.title)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Toggle(isOn: Binding(get: { wrap }, set: { value in withAnimation(.glide) { wrap = value } })) {
                        Label("Wrap Lines", systemImage: "text.word.spacing")
                    }
                    if model.state.panels {
                        Toggle(isOn: Binding(get: { !spacing }, set: { space(!$0) })) { Label("Hide Spacing Changes", systemImage: "paragraphsign") }
                    }
                    Button { refresh() } label: { Label("Reload", systemImage: "arrow.clockwise") }
                } label: {
                    Label("View Options", systemImage: "ellipsis")
                }
                .tint(palette.ink)
            }
        }
        .task(id: "\(thread?.id ?? ""):\(range.key):\(spacing):\(reads):\(model.live)") { await readSummary() }
        .onChange(of: "\(range.key):\(spacing)") { clear() }
        .onDisappear { keep() }
        .sheet(item: $side) { side in branchSheet(side).environment(\.palette, palette) }
        .sheet(item: $file) { file in FileViewer(file: file, connection: model.connection).environment(\.palette, palette) }
    }

    private func content(_ thread: MobileThreadView) -> some View {
        let placed = placed
        return ScrollViewReader { reader in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0, pinnedViews: .sectionHeaders) {
                    comparison
                    if case .read(.available(_, let files, let additions, let deletions)) = summary, !files.isEmpty {
                        progress(files, additions: additions, deletions: deletions) { next in reader.scrollTo(next, anchor: .top) }
                    }
                    if let words = words { emptiness(words).padding(.top, 24) }
                    ForEach(files) { file in
                        Color.clear.frame(height: 1 / displayScale).id(file.path)
                        section(file, comments: placed[file.path] ?? [], reader: reader)
                    }
                }
            }
            .coordinateSpace(.named("review"))
            .scrollDismissesKeyboard(.interactively)
            .refreshable {
                patches = [:]
                await readSummary()
            }
            .hardTopEdge()
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { bar(thread) }
        .animation(.glide, value: pick == nil)
        .animation(.glide, value: comments.isEmpty)
    }

    @ViewBuilder private func section(_ file: DiffFileSummary, comments: [Annotation], reader: ScrollViewProxy) -> some View {
        let shown = open.contains(file.path)
        Section {
            if shown {
                DiffFileBody(file: file, patch: patches[patchKey(file)], comments: comments, pick: pick?.path == file.path ? pick : nil, onTap: { row, rows in tap(row, in: rows, of: file) }, onComment: edit, onRetry: { read(file, force: true) })
                    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named("review")).minY } action: { tops.y[file.path] = $0 }
            }
        } header: {
            DiffFileHeader(file: file, open: shown, viewed: review.isViewed(file), comments: comments.count,
                           onToggle: { toggle(file, reader: reader) },
                           onViewed: { done in
                               change { $0.setViewed(file, done) }
                               if done == shown { toggle(file, reader: reader) }
                           },
                           onView: !model.state.panels || file.status == "deleted" || file.binary ? nil : { if let thread { self.file = FileReference(taskId: thread.id, path: file.path, line: nil) } })
        }
    }

    // MARK: What is compared

    @ViewBuilder private var comparison: some View {
        VStack(spacing: Space.s) {
            if case .commit(let hash) = range {
                CommitStrip(hash: hash) { compare(.uncommitted) }
            } else {
                Picker("Comparison", selection: Binding(get: { range == .uncommitted ? Mode.uncommitted : .branch }, set: { compare($0 == .branch ? branches : .uncommitted) })) {
                    Text("Uncommitted").tag(Mode.uncommitted)
                    Text("Branch").tag(Mode.branch)
                }
                .pickerStyle(.segmented)
                if case .branches(let base, let compare) = range {
                    HStack(spacing: Space.s) {
                        end("Compare", compare ?? "Working tree") { side = .compare }.disabled(!model.state.panels)
                        Image(systemName: "arrow.right").font(.footnote.weight(.semibold)).foregroundStyle(palette.quiet).accessibilityHidden(true)
                        end("With", base) { side = .base }.disabled(!model.state.panels)
                    }
                }
            }
        }
        .padding(EdgeInsets(top: Space.s, leading: Space.page, bottom: Space.s, trailing: Space.page))
    }

    private func end(_ label: String, _ name: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Text(name).font(.footnote.weight(.medium)).foregroundStyle(palette.ink).lineLimit(1).truncationMode(.middle)
                Image(systemName: "chevron.down").font(.caption2.weight(.bold)).foregroundStyle(palette.quiet)
            }
            .padding(.horizontal, Space.m)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(palette.raised, in: Capsule())
        }
        .buttonStyle(.press)
        .accessibilityLabel("\(label): \(name)")
    }

    @ViewBuilder private func branchSheet(_ side: Side) -> some View {
        if let thread, case .branches(let base, let compare) = branches {
            switch side {
            case .compare:
                BranchSheet(model: model, taskId: thread.id, title: "Compare", chosen: compare ?? "", remotes: true, creates: false, other: .init(label: "Working tree", detail: "The files as they are now", symbol: "folder")) { name, _ in
                    compareBranches(.branches(base: base, compare: name.isEmpty ? nil : name))
                }
            case .base:
                BranchSheet(model: model, taskId: thread.id, title: "Compare With", chosen: base == "HEAD" ? "" : base, remotes: true, creates: false, other: .init(label: "HEAD", detail: "The last commit", symbol: "smallcircle.filled.circle")) { name, _ in
                    compareBranches(.branches(base: name.isEmpty ? "HEAD" : name, compare: compare))
                }
            }
        }
    }

    private func compareBranches(_ picked: DiffRange) {
        change { $0.branches = picked }
        compare(picked)
    }

    /// How much is ticked off, which leads to the next file that is not.
    private func progress(_ files: [DiffFileSummary], additions: Int, deletions: Int, onNext: @escaping (String) -> Void) -> some View {
        let done = files.count(where: review.isViewed)
        return HStack(spacing: Space.s) {
            if done == 0 {
                Text("\(files.count) \(files.count == 1 ? "file" : "files") changed")
            } else if let next = files.first(where: { !review.isViewed($0) }) {
                Button { withAnimation(.glide) { onNext(next.path) } } label: {
                    HStack(spacing: 5) {
                        Text("\(done) of \(files.count) viewed")
                        Image(systemName: "arrow.down").font(.caption2.weight(.bold))
                    }
                    .frame(minHeight: 44)
                }
                .buttonStyle(.target)
                .accessibilityHint("Goes to the next file not viewed")
            } else {
                Label(files.count == 1 ? "Viewed" : "All \(files.count) viewed", systemImage: "checkmark").foregroundStyle(palette.success)
            }
            Spacer()
            Counts(additions: additions, deletions: deletions)
        }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(palette.muted)
        .frame(minHeight: 44)
        .padding(.horizontal, Space.page)
    }

    private func emptiness(_ words: String) -> some View {
        Group {
            if model.live, summary == .reading {
                HStack(spacing: Space.s) {
                    Spinner(size: 13, color: palette.muted)
                    Text("Reading the comparison").font(.subheadline).foregroundStyle(palette.muted).shimmer(palette.ink)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 40)
            } else {
                ContentUnavailableView {
                    Label(noteTitle, systemImage: isFailure ? "exclamationmark.triangle" : model.live ? "plus.forwardslash.minus" : "icloud.slash")
                } description: {
                    Text(words)
                } actions: {
                    if model.live, isFailure {
                        Button("Try Again") { refresh() }.foregroundStyle(palette.accent)
                    } else if model.live, !spacing, model.state.panels {
                        Button("Show Spacing Changes") { space(true) }.foregroundStyle(palette.accent)
                    }
                }
            }
        }
    }

    // MARK: Comments

    @ViewBuilder private func bar(_ thread: MobileThreadView) -> some View {
        if let pick, let rows = rows(pick.path), let span = pick.span(in: rows) {
            DiffCommentBar(place: "\(Diff.split(pick.path).name) \(Diff.lines(rows[span]))", single: span.count == 1, note: $note, editing: editing != nil, onRemove: {
                if let editing { model.unquote(editing, in: thread.id) }
                clear()
            }, onClear: { if unsaved { discarding = true } else { clear() } }) { comment(on: pick, rows[span]) }
            .confirmationDialog("Discard this comment?", isPresented: $discarding, titleVisibility: .visible) {
                Button("Discard", role: .destructive, action: clear)
            }
            .transition(.move(edge: .bottom).combined(with: .opacity))
        } else if !comments.isEmpty {
            Button { model.path.removeAll { $0.panel } } label: {
                ActionLabel(title: "\(comments.count) \(comments.count == 1 ? "Comment" : "Comments") · Go to Message", symbol: "text.bubble")
            }
            .buttonStyle(.press)
            .padding(.horizontal, Space.page)
            .padding(.vertical, Space.s)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }

    private func rows(_ path: String) -> [DiffRow]? {
        guard let file = files.first(where: { $0.path == path }), case .rows(let rows) = patches[patchKey(file)] else { return nil }
        return rows
    }

    private func tap(_ row: DiffRow, in rows: [DiffRow], of file: DiffFileSummary) {
        guard model.state.panels, row.kind != .hunk else { return }
        if editing != nil { keep() }
        let next = pick.map { $0.tapping(row, path: file.path, in: rows) } ?? DiffPick(path: file.path, row: row.id)
        if next == nil || pick != nil && next?.path != pick?.path { keep() }
        pick = next
        picking = thread?.id
        UISelectionFeedbackGenerator().selectionChanged()
    }

    private func edit(_ comment: Annotation) {
        keep()
        pick = DiffPick(comment)
        picking = thread?.id
        note = comment.note
        editing = comment.id
    }

    /// Whether the note holds words its comment does not.
    private var unsaved: Bool {
        let words = note.trimmingCharacters(in: .whitespacesAndNewlines)
        return !words.isEmpty && words != comments.first { $0.id == editing }?.note
    }

    private func comment(on pick: DiffPick, _ lines: ArraySlice<DiffRow>) {
        if let picking {
            model.quote(Diff.comment(on: pick, rows: lines, range: range, note: note.trimmingCharacters(in: .whitespacesAndNewlines), id: editing ?? UUID().uuidString.lowercased()), in: picking)
        }
        clear()
    }

    /// Makes the comment being written one, before what it is on leaves the screen.
    private func keep() {
        guard unsaved, let pick, let rows = rows(pick.path), let span = pick.span(in: rows) else { return clear() }
        comment(on: pick, rows[span])
    }

    private func space(_ shown: Bool) {
        keep()
        spacing = shown
    }

    private func clear() {
        pick = nil
        note = ""
        editing = nil
    }

    private var files: [DiffFileSummary] {
        if case .read(.available(let read, let files, _, _)) = summary, read.key == range.key { return files }
        return []
    }

    private var isFailure: Bool {
        switch summary {
        case .failed, .read(.error): true
        default: false
        }
    }

    private var noteTitle: String {
        if !model.live { return "Offline" }
        if isFailure { return "Couldn't Read Changes" }
        return "No Changes"
    }

    private var words: String? {
        guard model.live else { return "Waiting for the line to come back." }
        switch summary {
        case .reading: return "Reading the comparison…"
        case .failed(let message), .read(.error(let message)): return message
        case .read(.unknown): return "The checkout is no longer registered."
        case .read(.unavailable(let reason)): return "The checkout is \(reason)."
        case .read(.available(_, let files, _, _)): return files.isEmpty ? "Nothing differs in this comparison." : nil
        }
    }

    private func patchKey(_ file: DiffFileSummary) -> String { "\(range.key)|\(spacing)|\(file.path)|\(file.fingerprint)" }

    private func refresh() {
        patches = [:]
        reads += 1
    }

    private func readSummary() async {
        guard model.live, let thread else { return }
        let range = range, spacing = spacing
        if read != "\(range.key):\(spacing)" {
            summary = .reading
            open = []
        }
        do {
            let result = try await model.connection.query(.diffSummary(taskId: thread.id, range: range, spacing: spacing ? true : nil))
            guard !Task.isCancelled else { return }
            summary = .read(try result.decode(DiffSummaryResult.self))
            read = "\(range.key):\(spacing)"
            for file in files where open.contains(file.path) { read(file, force: false) }
        } catch {
            guard !Task.isCancelled else { return }
            summary = .failed(error.localizedDescription)
        }
    }

    /// A file folded while its lines run past the top keeps its own row in view.
    private func toggle(_ file: DiffFileSummary, reader: ScrollViewProxy) {
        if open.remove(file.path) == nil {
            open.insert(file.path)
            read(file, force: false)
            return
        }
        if pick?.path == file.path { keep() }
        if let top = tops.y.removeValue(forKey: file.path), top < 0 { reader.scrollTo(file.path, anchor: .top) }
    }

    /// A file is read when it is opened, and again only when its counts say it has changed underneath.
    private func read(_ file: DiffFileSummary, force: Bool) {
        guard !file.binary, let thread else { return }
        let key = patchKey(file)
        if !force, let held = patches[key] {
            if case .failed = held {} else { return }
        }
        patches[key] = .reading
        let range = range, spacing = spacing
        Task {
            do {
                let result = try await model.connection.query(.diffPatch(taskId: thread.id, range: range, path: file.path, previousPath: file.previousPath, spacing: spacing ? true : nil))
                switch try result.decode(DiffPatchResult.self) {
                case .available(let patch): patches[key] = .rows(Diff.rows(patch))
                case .tooLarge: patches[key] = .tooLarge
                case .error(let message): patches[key] = .failed(message)
                }
            } catch {
                patches[key] = .failed(error.localizedDescription)
            }
        }
    }
}

struct Counts: View {
    var additions: Int
    var deletions: Int
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 6) {
            if additions > 0 || deletions == 0 { Text("+\(additions)").foregroundStyle(palette.success) }
            if deletions > 0 { Text("−\(deletions)").foregroundStyle(palette.danger) }
        }
        .font(.footnote.monospacedDigit().weight(.medium))
    }
}

