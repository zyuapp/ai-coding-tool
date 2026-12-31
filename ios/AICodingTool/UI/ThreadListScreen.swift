import SwiftUI

/// Every computer's threads, ranked the way the desktop's sidebar ranks them: what wants the user first.
struct ThreadListScreen: View {
    var model: PhoneModel
    @Environment(\.palette) private var palette
    @State private var renaming: ListedThread?
    @State private var archiving: ArchiveAsk?
    @State private var now = Date()
    @State private var query = ""

    private struct ListSection: Identifiable {
        var key: KeyPath<ThreadList, [ListedThread]>
        var id: String
        var label: String
    }

    /// The list's sections, in the order the desktop draws them.
    private static let sections = [
        ListSection(key: \.pinned, id: "pinned", label: "Pinned"),
        ListSection(key: \.priority, id: "priority", label: "Priority"),
        ListSection(key: \.running, id: "running", label: "Running"),
        ListSection(key: \.threads, id: "threads", label: "Threads"),
        ListSection(key: \.snoozed, id: "snoozed", label: "Snoozed"),
    ]

    private var computers: [ComputerThreads] { model.computers.threads }
    /// The computers the list draws from.
    private var shown: [ComputerThreads] { ThreadList.shown(computers, picked: model.pickedComputers) }
    /// Whether the list leaves any computer out.
    private var fewer: Bool { shown.count < computers.count }
    private var filterable: [ListedProject] { ThreadList.projects(computers, picked: model.pickedComputers, chosen: model.activityProject) }
    /// A project no computer shown lists narrows nothing.
    private var narrowed: ListedProject? { filterable.first { $0.id == model.activityProject } }
    private var archived: Int { shown.reduce(0) { $0 + ($1.archived ?? 0) } }

    private var searching: Bool { !query.trimmingCharacters(in: .whitespaces).isEmpty }

    private var bare: Bool { !computers.contains { $0.groups.contains { !$0.threads.isEmpty } } }

    /// Which computers the list is from, and which of them is out of reach.
    private var subtitle: String? {
        guard computers.count > 1 else { return computers.first?.name }
        let away = shown.filter { $0.reach == .away }
        let from = shown.count == 1 ? shown[0].name : "\(shown.count) computers"
        if away.isEmpty { return from }
        return shown.count == 1 ? "\(from) · Offline" : away.count == 1 ? "\(from) · \(away[0].name) offline" : "\(from) · \(away.count) offline"
    }

    var body: some View {
        let list = ThreadList(computers, picked: model.pickedComputers, project: narrowed?.id, query: query)
        List {
            if let line = model.computers.home, let home = line.threads.home, !searching { HomeRow(home: home, away: line.threads.reach == .away) { model.openHome() } }
            if bare {
                Group {
                    if !computers.contains(where: \.loaded) { ProgressView("Loading threads").frame(maxWidth: .infinity, minHeight: 280) } else { EmptyList { model.startFromList() } }
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            } else if list.isEmpty {
                Group {
                    if searching {
                        ContentUnavailableView.search(text: query.trimmingCharacters(in: .whitespaces))
                    } else {
                        ContentUnavailableView("No Threads", systemImage: "desktopcomputer", description: Text(shown.count == 1 ? "Nothing on \(shown[0].name)." : "Nothing on these computers."))
                    }
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .padding(.top, 40)
            } else {
                ForEach(Self.sections) { section in
                    let threads = list[keyPath: section.key]
                    if !threads.isEmpty {
                        sectionView(id: section.id, label: section.label, threads: threads, list: list)
                    }
                }
            }
            if !searching, archived > 0 {
                ArchivedLink(count: archived) { model.path.append(.archived) }
            }
        }
        .listStyle(.plain)
        .animation(.glide, value: list)
        .hardTopEdge()
        .listSectionSpacing(0)
        .environment(\.defaultMinListRowHeight, 0)
        // Row separators keep the tint they were first drawn with, so a theme change redraws the list.
        .id(palette.id)
        .scrollContentBackground(.hidden)
        .screenBackground(palette)
        .notice(model)
        .navigationTitle(narrowed?.name ?? "Threads")
        .navigationBarTitleDisplayMode(.large)
        .barSubtitle(subtitle)
        .searchable(text: $query, prompt: "Search Threads")
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { ComputerButton(model: model) }
            if filters || filtersComputers || unread {
                ToolbarItem(placement: .topBarTrailing) { listMenu }
            }
            if #available(iOS 26, *) {
                DefaultToolbarItem(kind: .search, placement: .bottomBar)
                ToolbarSpacer(.fixed, placement: .bottomBar)
                ToolbarItem(placement: .bottomBar) { composeButton }
            } else {
                ToolbarItem(placement: .topBarTrailing) { composeButton }
            }
        }
        .sheet(item: $renaming) { row in
            RenameSheet(title: row.thread.title) { title in model.send(.rename(row.thread.id, title: title), to: row.origin) }
        }
        .archiveConfirmation($archiving, restorable: computers.first { $0.origin == archiving?.origin }?.archived != nil) { asked in
            if let origin = asked.origin { model.send(.archive(asked.id), to: origin) }
        }
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(30))
                now = Date()
            }
        }
    }

    private var composeButton: some View {
        let start = model.start
        return Button { model.startFromList() } label: {
            Label("New Thread", systemImage: "square.and.pencil")
        }
        .tint(palette.ink)
        .accessibilityLabel("New thread\(start?.project.map { " in \($0.name)" } ?? "")\(model.computers.several ? start.map { " on \($0.line.name)" } ?? "" : "")")
    }

    private var filtersComputers: Bool { computers.count > 1 }
    private var filters: Bool { filterable.count > 1 || narrowed != nil }

    /// Whether there is anything to mark read, on a computer that takes it from a phone.
    private var unread: Bool { shown.contains(where: \.unread) }

    /// Which computers' and which project's threads the list shows, and marking them all read.
    private var listMenu: some View {
        Menu {
            if filtersComputers {
                Section("Computers") {
                    Toggle("All Computers", isOn: Binding(get: { !fewer }, set: { _ in model.pickedComputers = [] }))
                    ForEach(computers) { computer in
                        Toggle(isOn: Binding(get: { fewer && shown.contains { $0.origin == computer.origin } }, set: { pick(computer, $0) })) {
                            Text(Format.middleTruncated(computer.name, limit: 26))
                            if let away = computer.reach.label { Text(away) }
                        }
                    }
                }
                .menuActionDismissBehavior(.disabled)
            }
            if filters {
                Picker("Show Threads In", selection: Binding(get: { narrowed?.id ?? "" }, set: { model.activityProject = $0.isEmpty ? nil : $0 })) {
                    Text("All Projects").tag("")
                    ForEach(filterable) { project in
                        Text(Format.middleTruncated([project.name, project.computer].compactMap { $0 }.joined(separator: " · "), limit: 32)).tag(project.id)
                    }
                }
                .pickerStyle(.inline)
            }
            if unread {
                Button { model.readAll() } label: { Label("Mark All as Read", systemImage: "envelope.open") }
            }
        } label: {
            if filters || filtersComputers { Label("Filter Threads", systemImage: "line.3.horizontal.decrease") } else { Label("More", systemImage: "ellipsis") }
        }
        // Tinted only while it narrows the list, which is what the color says.
        .tint(narrowed != nil || fewer ? palette.accent : palette.ink)
        .accessibilityValue([fewer ? shown.map(\.name).joined(separator: ", ") : nil, narrowed?.name].compactMap { $0 }.joined(separator: ", "))
    }

    /// Ticks a computer on or off. Every one ticked is the same as none.
    private func pick(_ computer: ComputerThreads, _ on: Bool) {
        var picked = fewer ? Set(shown.map(\.origin.absoluteString)) : []
        if on { picked.insert(computer.origin.absoluteString) } else { picked.remove(computer.origin.absoluteString) }
        model.pickedComputers = picked.count == computers.count ? [] : picked
    }

    @ViewBuilder
    private func sectionView(id: String, label: String, threads: [ListedThread], list: ThreadList) -> some View {
        let key = "activity:\(id)"
        let open = !model.folded.contains(key)
        let dismissable = id == "priority" ? threads.filter { $0.thread.attention && !$0.away } : []
        let first = Self.sections.first { !list[keyPath: $0.key].isEmpty }?.id
        Section {
            SectionHeading(label: label, count: threads.count, open: open, mark: open ? nil : Format.groupMark(threads.filter { !$0.away }.map(\.thread)), onToggle: {
                withAnimation(.glide) { model.toggleFolded(key) }
            }, onDismissAll: dismissable.isEmpty || searching ? nil : { model.dismissAll(dismissable, projectId: narrowed?.id) }, quiet: model.notice != nil)
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: id == first ? 4 : 14, leading: ThreadRow.leading, bottom: 2, trailing: Space.page))
            if open {
                ForEach(threads) { row in
                    ThreadRow(row: row, now: now, snoozed: id == "snoozed", last: row.id == threads.last?.id, model: model, onRename: { renaming = row }, onArchive: { archiving = $0 })
                }
            }
        }
    }
}

/// A section's title, which folds it, with its count and, while open, the way to clear it. Its
/// chevron sits in the gutter, so the label starts where the rows' titles do.
private struct SectionHeading: View {
    var label: String
    var count: Int
    var open: Bool
    var mark: Format.GroupMark?
    var onToggle: () -> Void
    var onDismissAll: (() -> Void)?
    var quiet = false
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(alignment: .center, spacing: Space.s) {
            Button(action: onToggle) {
                HStack(alignment: .center, spacing: ThreadRow.spacing) {
                    Image(systemName: "chevron.down")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(palette.quiet)
                        .rotationEffect(.degrees(open ? 0 : -90))
                        .frame(width: Space.gutter)
                    Text(label).font(.footnote.weight(.semibold)).foregroundStyle(palette.mutedStrong)
                    if count > 0 {
                        Text("\(count)")
                            .font(.footnote.monospacedDigit())
                            .foregroundStyle(palette.quiet)
                            .contentTransition(.numericText())
                    }
                    if let mark {
                        StatusDot(kind: mark == .needsYou ? .needsYou : .unread)
                            .padding(.leading, 2)
                            .transition(.pop)
                            .accessibilityLabel(mark == .needsYou ? "Needs you" : "Unread")
                    }
                    Spacer(minLength: 0)
                }
                .frame(minHeight: 32)
                .contentShape(Rectangle())
            }
            .buttonStyle(.target)
            .accessibilityAddTraits(.isHeader)
            .accessibilityValue(open ? "Expanded" : "Collapsed")
            if let onDismissAll {
                Button("Dismiss All", action: onDismissAll)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(quiet ? palette.inkDim : palette.accent)
                    .buttonStyle(.target)
            }
        }
    }
}

/// The way to the archive, below every section, as Mail keeps Recently Deleted below its mailboxes.
private struct ArchivedLink: View {
    var count: Int
    var onOpen: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: ThreadRow.spacing) {
                Image(systemName: "archivebox").font(.footnote.weight(.medium)).foregroundStyle(palette.muted).frame(width: Space.gutter)
                Text("Archived").font(.body).foregroundStyle(palette.inkSoft)
                Spacer(minLength: Space.s)
                Text("\(count)").font(.footnote.monospacedDigit()).foregroundStyle(palette.muted)
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(palette.quiet)
            }
            .padding(.vertical, Space.m)
        }
        .buttonStyle(RowPress())
        .listRowInsets(EdgeInsets(top: 18, leading: ThreadRow.leading, bottom: Space.s, trailing: Space.page))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .accessibilityValue(count == 1 ? "1 thread" : "\(count) threads")
    }
}

/// What the list shows before the computer has any threads.
private struct EmptyList: View {
    var onStart: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(spacing: Space.xl) {
            VStack(spacing: 6) {
                Text("No threads yet").font(.title2.weight(.semibold)).foregroundStyle(palette.ink)
                Text("Start one here, or on your computer.").font(.body).foregroundStyle(palette.muted)
            }
            .multilineTextAlignment(.center)
            Button(action: onStart) {
                ActionLabel(title: "New Thread", symbol: "square.and.pencil").frame(maxWidth: 220)
            }
            .buttonStyle(.press)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 96)
    }
}

struct ThreadRow: View {
    var row: ListedThread
    var now: Date
    var snoozed = false
    /// The last row of its section, which draws no line beneath it.
    var last = false
    var model: PhoneModel
    var onRename: () -> Void
    var onArchive: (ArchiveAsk) -> Void
    @Environment(\.palette) private var palette

    /// Where a row begins, the gap after its gutter, and so where its text does.
    static let leading: CGFloat = 10
    static let spacing: CGFloat = 6
    static let textEdge = leading + Space.gutter + spacing

    private var thread: MobileThreadEntry { row.thread }
    private var needsYou: Bool { thread.status == "awaiting-approval" || thread.waiting == true }
    private var running: Bool { thread.status == "running" && !needsYou && !row.away }
    /// A row with news for the user is set heavier than one they have read.
    private var fresh: Bool { needsYou || thread.unread && !row.away || thread.attention }

    var body: some View {
        Button { model.openThread(thread.id, title: thread.title, project: thread.projectName, on: model.computers.line(row.origin)) } label: {
            HStack(alignment: .firstTextBaseline, spacing: Self.spacing) {
                mark
                    .frame(width: Space.gutter)
                    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5.5 }
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: Space.s) {
                        Text(thread.title.isEmpty ? "Untitled thread" : thread.title)
                            .font(.body.weight(fresh ? .semibold : .regular))
                            .foregroundStyle(fresh ? palette.ink : palette.inkSoft)
                            .lineLimit(1)
                        Spacer(minLength: 0)
                        Text(Format.relativeTime(thread.lastActivityAt, now: now))
                            .font(.footnote.monospacedDigit())
                            .foregroundStyle(palette.muted)
                            .contentTransition(.numericText())
                            .layoutPriority(1)
                    }
                    if let headline = thread.headline {
                        Text(headline)
                            .font(.subheadline)
                            .foregroundStyle(palette.mutedStrong)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    meta
                }
            }
            .padding(.vertical, 11)
            .opacity(row.away ? 0.5 : 1)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowPress())
        .listRowInsets(EdgeInsets(top: 0, leading: Self.leading, bottom: 0, trailing: Space.page))
        .alignmentGuide(.listRowSeparatorLeading) { _ in Space.gutter + Self.spacing }
        .alignmentGuide(.listRowSeparatorTrailing) { $0.width + Space.page }
        .listRowBackground(Color.clear)
        .listRowSeparator(last ? .hidden : .visible, edges: .bottom)
        .listRowSeparatorTint(palette.lineSoft)
        .contextMenu { menuItems }
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            if thread.attention {
                Button { send(.dismiss(thread.id)) } label: { Label("Dismiss", systemImage: "checkmark") }
                    .tint(palette.success)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityValue([row.away ? "Offline" : nil, needsYou ? "Needs you" : nil, running ? "Running" : nil, thread.unread ? "Unread" : nil].compactMap { $0 }.joined(separator: ", "))
        .accessibilityAction(named: "Fork") { send(.fork(thread.id, worktree: false)) }
    }

    /// The project and the computer, then what the thread is doing; a thread that needs the user says so in
    /// the accent. Long names give way before what it is doing does.
    private var meta: some View {
        let until = thread.snoozedUntil.map { "Snoozed until \(Format.liftTime($0, now: now))" } ?? "Snoozed"
        let state = row.away ? "Offline" : needsYou ? "Needs you" : snoozed ? until : Format.stateLabel(thread)
        let failed = !row.away && !snoozed && thread.outcome == "failed" && thread.status == "idle"
        return HStack(spacing: 0) {
            Text(thread.projectName ?? "No project").truncationMode(.middle)
            if let computer = row.computer { Text(" · \(computer)").truncationMode(.middle) }
            if let state {
                (Text(" · ") + Text(state).foregroundStyle(needsYou && !row.away ? palette.accent : failed ? palette.danger : palette.muted)).layoutPriority(1)
            }
        }
        .foregroundStyle(palette.muted)
        .font(.footnote)
        .lineLimit(1)
    }

    @ViewBuilder private var mark: some View {
        if needsYou {
            StatusDot(kind: .needsYou)
        } else if running {
            RunningMark()
        } else if row.away {
            Color.clear.frame(height: 8)
        } else if thread.unread, thread.status == "stopped" {
            RoundedRectangle(cornerRadius: 2).fill(palette.mutedStrong).frame(width: 8, height: 8)
        } else if thread.unread {
            StatusDot(kind: .unread)
        } else if snoozed {
            Image(systemName: "moon.zzz.fill").font(.caption).foregroundStyle(palette.quiet)
        } else if thread.attention, thread.outcome == "finished" {
            Image(systemName: "checkmark.circle.fill").font(.footnote).foregroundStyle(palette.success)
        } else if thread.attention, thread.outcome == "failed" {
            Image(systemName: "exclamationmark.circle.fill").font(.footnote).foregroundStyle(palette.danger)
        } else {
            Color.clear.frame(height: 8)
        }
    }

    private func askArchive() {
        onArchive(ArchiveAsk(id: thread.id, title: thread.title, running: thread.status == "running" || thread.status == "awaiting-approval", origin: row.origin))
    }

    private func send(_ command: PhoneCommand) { model.send(command, to: row.origin) }

    @ViewBuilder private var menuItems: some View {
        if thread.attention {
            Section {
                Button { send(.dismiss(thread.id)) } label: { Label("Dismiss", systemImage: "checkmark.circle") }
            }
        }
        if let pinned = thread.pinned {
            Button { send(.taskSetPinned(taskId: thread.id, pinned: !pinned)) } label: { Label(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin") }
        }
        if thread.snoozable == true {
            Menu {
                ForEach(SnoozeOption.allCases) { option in
                    Button(option.label) { send(.snooze(thread.id, hours: option.hours)) }
                }
            } label: {
                Label("Snooze", systemImage: "moon.zzz")
            }
        } else if thread.snoozedUntil != nil {
            Button { send(.unsnooze(thread.id)) } label: { Label("Unsnooze", systemImage: "sun.max") }
        }
        Section {
            Button(action: onRename) { Label("Rename…", systemImage: "pencil") }
            Button { send(.fork(thread.id, worktree: false)) } label: { Label("Fork", systemImage: "arrow.triangle.branch") }
            if thread.coordinator != true, let line = model.computers.line(row.origin) { MoveUnderMenu(computer: line, threadId: thread.id) }
        }
        Button(role: .destructive) { askArchive() } label: { Label("Archive…", systemImage: "archivebox") }
    }
}

struct StatusDot: View {
    enum Kind { case needsYou, unread }
    var kind: Kind
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var breathing = false

    var body: some View {
        switch kind {
        case .needsYou:
            Circle().fill(palette.accent).frame(width: 9, height: 9)
                .background {
                    Circle()
                        .fill(palette.accent.opacity(breathing ? 0.08 : 0.26))
                        .frame(width: 17, height: 17)
                        .scaleEffect(breathing ? 1.12 : 0.9)
                        .animation(reduceMotion ? nil : .easeInOut(duration: 1.6).repeatForever(autoreverses: true), value: breathing)
                }
                .onAppear { breathing = true }
        case .unread: Circle().fill(palette.info).frame(width: 9, height: 9)
        }
    }
}

/// A thread at work.
struct RunningMark: View {
    var body: some View {
        Spinner(size: 13).accessibilityLabel("Working")
    }
}

/// A row that lights behind its content while pressed, as a system list row highlights.
struct RowPress: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        Pressed(pressed: configuration.isPressed) { configuration.label.contentShape(Rectangle()) }
    }

    private struct Pressed<Label: View>: View {
        var pressed: Bool
        @ViewBuilder var label: Label
        @Environment(\.palette) private var palette

        var body: some View {
            label
                .background {
                    RoundedRectangle(cornerRadius: Radius.block, style: .continuous)
                        .fill(palette.raised)
                        .padding(.horizontal, -6)
                        .opacity(pressed ? 1 : 0)
                }
                .animation(.easeOut(duration: pressed ? 0.04 : 0.28), value: pressed)
        }
    }
}
