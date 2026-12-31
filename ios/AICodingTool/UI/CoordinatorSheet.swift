import SwiftUI

/// A coordinator's threads at a glance, above its conversation: how many, and how many work or wait.
struct CoordinatorStrip: View {
    var members: [MobileMember]
    var onOpen: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        let (waiting, working) = members.standing
        let said = [members.isEmpty ? "No threads yet" : nil, waiting > 0 ? "\(waiting) \(waiting == 1 ? "needs" : "need") you" : nil, working > 0 ? "\(working) working" : nil].compactMap { $0 }
        Button(action: onOpen) {
            HStack(spacing: 10) {
                GlyphDisc(symbol: "person.2.fill", size: 30)
                VStack(alignment: .leading, spacing: 1) {
                    Text(members.isEmpty ? "Coordinating" : "Coordinating \(members.count) \(members.count == 1 ? "thread" : "threads")")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                    if !said.isEmpty {
                        Text(said.joined(separator: " · ")).font(.footnote).foregroundStyle(waiting > 0 ? palette.accent : palette.muted)
                    }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(palette.quiet)
            }
            .strip()
        }
        .buttonStyle(.press)
        .padding(.horizontal, Space.card)
        .padding(.vertical, Space.xs)
        .accessibilityHint("Shows its threads, memory and usage")
    }
}

/// Whose thread the open one is, above its conversation, with what it was asked behind a tap.
struct PlaceStrip: View {
    var place: MobilePlace
    var onOpen: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: 10) {
                GlyphDisc(symbol: "person.2.fill", size: 30)
                VStack(alignment: .leading, spacing: 1) {
                    Text(place.lead.map { "Works under \($0.title)" } ?? "Brief").font(.subheadline.weight(.semibold)).foregroundStyle(palette.ink).lineLimit(1)
                    if let said = place.asking ?? place.lead?.computer.map({ "On \($0)" }) ?? place.brief?.intent {
                        Text(said).font(.footnote).foregroundStyle(place.asking == nil ? palette.muted : palette.accent).lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(palette.quiet)
            }
            .strip()
        }
        .buttonStyle(.press)
        .padding(.horizontal, Space.card)
        .padding(.vertical, Space.xs)
        .accessibilityHint("Shows its coordinator and brief")
    }
}

/// A thread's coordinator and the brief it was handed.
struct PlaceSheet: View {
    var place: MobilePlace
    /// Goes to the coordinator. Absent when no computer here holds it.
    var onLead: (() -> Void)?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette

    var body: some View {
        SheetFrame(title: place.lead == nil ? "Brief" : "Coordinator") {
            List {
                if let lead = place.lead {
                    Section {
                        Button {
                            dismiss()
                            onLead?()
                        } label: {
                            HStack(spacing: 12) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(lead.title).foregroundStyle(palette.ink)
                                    if let said = place.asking ?? lead.computer.map({ "On \($0)" }) {
                                        Text(said).font(.footnote).foregroundStyle(place.asking == nil ? palette.muted : palette.accent)
                                    }
                                }
                                Spacer(minLength: 8)
                                if onLead != nil { Text(place.asking == nil ? "Open" : "Answer").foregroundStyle(palette.accent) }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.target)
                        .disabled(onLead == nil)
                        .sheetRow()
                    } header: {
                        SectionLabel("Works under")
                    }
                }
                if let brief = place.brief {
                    part("Your words", brief.intent)
                    part("Done when", brief.doneWhen)
                    part("Delivers", brief.delivers)
                }
            }
        } actions: {
            SheetClose { dismiss() }
        }
        .presentationDetents([.medium, .large])
    }

    private func part(_ label: String, _ text: String) -> some View {
        Section {
            Text(text).foregroundStyle(palette.ink).textSelection(.enabled).sheetRow()
        } header: {
            SectionLabel(label)
        }
    }
}

/// A coordinator's overview: its purpose and what its threads run on, those threads by what they need
/// from the user, its memory, the checkouts it uses, and what it all cost.
struct CoordinatorSheet: View {
    var model: PhoneModel
    var thread: MobileThreadView
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var showing: Set<String> = []
    @State private var stopping = false

    var body: some View {
        let members = thread.members ?? []
        SheetFrame(title: "Coordinator") {
            List {
                if let coordination = thread.coordination { about(coordination) }
                if members.isEmpty {
                    Text("No threads yet. Ask it to start some.").foregroundStyle(palette.muted).listRowBackground(Color.clear)
                }
                ForEach(OverviewGroup.of(members)) { group in section(group) }
                if let coordination = thread.coordination {
                    memory(coordination)
                    totals(coordination)
                }
            }
        } actions: {
            SheetClose { dismiss() }
        }
        .presentationDetents([.large])
        .animation(.glide, value: members.map { "\($0.id) \($0.overviewGroup)" })
        .stopAllConfirmation(thread.title, isPresented: $stopping) { model.send(.stopAll(thread.id)) }
        .onAppear { if thread.coordination != nil { model.send(.pullRequestReadMembers(taskId: thread.id)) } }
    }

    private func about(_ coordination: MobileCoordination) -> some View {
        Section {
            NavigationLink {
                TextPage(title: "Purpose", text: coordination.purpose ?? "", placeholder: "What it is for", limit: 200, required: false) { model.send(.memorySetPurpose(taskId: thread.id, purpose: $0.isEmpty ? nil : $0)) }
            } label: {
                if let purpose = coordination.purpose {
                    Text(purpose).foregroundStyle(palette.ink)
                } else {
                    Text("Add a Purpose").foregroundStyle(palette.accent)
                }
            }
            .sheetRow()
            if let runsOn = coordination.runsOn {
                if let engine = runsOn.engine, model.catalog.model(engine, runsOn.model) != nil {
                    NavigationLink { ThreadModelPage(catalog: model.catalog, chosen: runsOn, favorites: model.view.settings?.favorites ?? []) { model.send(.coordinationSetThreadModel(taskId: thread.id, engine: $0, model: $1, effort: $2)) } } label: { runsOnRow(runsOn) }
                        .sheetRow()
                } else {
                    runsOnRow(runsOn).sheetRow()
                }
            }
        }
    }

    private func runsOnRow(_ runsOn: MobileThreadModel) -> some View {
        let spec = runsOn.engine.flatMap { model.catalog.model($0, runsOn.model) }
        let effort = runsOn.effort.map { model.catalog.effort($0).label }
        return LabeledContent {
            Text([spec?.label ?? runsOn.model, effort].compactMap { $0 }.joined(separator: " · ")).foregroundStyle(palette.muted)
        } label: {
            Text("Threads run on").foregroundStyle(palette.ink)
        }
    }

    /// Resolved threads stay folded until asked for.
    @ViewBuilder private func section(_ group: OverviewGroup) -> some View {
        let folds = group.id == "resolved"
        let open = !folds || showing.contains(group.id)
        Section {
            if open {
                ForEach(group.members) { row($0) }
            }
        } header: {
            HStack(spacing: Space.s) {
                if folds {
                    Button {
                        withAnimation(.glide) { if showing.remove(group.id) == nil { showing.insert(group.id) } }
                    } label: {
                        HStack(spacing: 6) {
                            SectionLabel("\(group.label) \(group.members.count)")
                            Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(palette.quiet).rotationEffect(.degrees(open ? 90 : 0))
                        }
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.target)
                    .accessibilityHint(open ? "Hides them" : "Shows them")
                } else {
                    SectionLabel("\(group.label) \(group.members.count)")
                }
                Spacer(minLength: 0)
                if group.id == "working", thread.stoppable == true {
                    Button("Stop All", role: .destructive) { stopping = true }
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(palette.danger)
                    .textCase(nil)
                    .minimumTapTarget()
                }
            }
        }
    }

    @ViewBuilder private func row(_ member: MobileMember) -> some View {
        Group {
            if member.openable {
                NavigationLink {
                    MemberTranscript(model: model, member: member) {
                        dismiss()
                        model.openThread(member.id, title: member.title, project: member.computer ?? thread.projectName)
                    }
                } label: {
                    MemberRow(member: member) { take($0, member) }
                }
            } else {
                MemberRow(member: member) { take($0, member) }
                    .accessibilityHint(member.online == false ? "\(member.computer ?? "Its computer") is offline" : "Open it on \(member.computer ?? "that computer")")
            }
        }
        .sheetRow()
        .swipeActions(edge: .trailing, allowsFullSwipe: true) { resolution(member) }
        .contextMenu { resolution(member) }
    }

    @ViewBuilder private func resolution(_ member: MobileMember) -> some View {
        if member.resolvable == true {
            Button { model.send(.taskResolve(taskId: member.id)) } label: { Label("Resolve", systemImage: "checkmark") }.tint(palette.success)
        } else if member.overviewGroup == "resolved" {
            Button { model.send(.taskReopen(taskId: member.id)) } label: { Label("Reopen", systemImage: "arrow.uturn.backward") }.tint(palette.info)
        }
    }

    private func take(_ step: MobileNextStep, _ member: MobileMember) {
        model.send(.coordinationNextStep(taskId: member.id, step: step.id))
    }

    private func memory(_ coordination: MobileCoordination) -> some View {
        Section {
            ForEach(coordination.notes) { note in
                NavigationLink {
                    TextPage(title: "Note", text: note.text, placeholder: "Something to remember", limit: 500) { model.send(.memoryEdit(taskId: thread.id, noteId: note.id, text: $0)) }
                } label: {
                    Text(note.text).foregroundStyle(palette.ink).lineLimit(4)
                }
                .sheetRow()
                .swipeActions(edge: .trailing, allowsFullSwipe: false) { forget(note) }
                .contextMenu { forget(note) }
            }
            if !coordination.full {
                NavigationLink {
                    TextPage(title: "New Note", text: "", placeholder: "Something to remember", limit: 500) { model.send(.memoryAdd(taskId: thread.id, text: $0)) }
                } label: {
                    Text("Add a Note").foregroundStyle(palette.accent)
                }
                .sheetRow()
            }
        } header: {
            SectionLabel("Memory")
        } footer: {
            if coordination.full { Text("Its memory is full. Forget a note to add another.").foregroundStyle(palette.muted) }
        }
    }

    private func forget(_ note: MobileMemoryNote) -> some View {
        Button(role: .destructive) { model.send(.memoryForget(taskId: thread.id, noteId: note.id)) } label: { Label("Forget", systemImage: "trash") }.tint(palette.danger)
    }

    @ViewBuilder private func totals(_ coordination: MobileCoordination) -> some View {
        if coordination.usage != nil || !coordination.worktrees.isEmpty {
            Section {
                if !coordination.worktrees.isEmpty {
                    NavigationLink { MemberWorktreesPage(model: model, threadId: thread.id) } label: { LabeledContent("Worktrees", value: "\(coordination.worktrees.count)").foregroundStyle(palette.ink) }
                        .sheetRow()
                }
                if let usage = coordination.usage {
                    NavigationLink { SpendPage(catalog: model.catalog, usage: usage) } label: { LabeledContent("Usage", value: "\(Format.tokens(usage.total)) tokens").foregroundStyle(palette.ink) }
                        .sheetRow()
                }
            }
        }
    }
}

/// One thread under a coordinator: how it stands, where it runs, and what its pull request wants next.
private struct MemberRow: View {
    var member: MobileMember
    var onStep: (MobileNextStep) -> Void
    @Environment(\.palette) private var palette
    @Environment(\.openURL) private var openURL

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            MemberMark(member: member).frame(width: 20)
            VStack(alignment: .leading, spacing: 3) {
                Text(member.title).foregroundStyle(palette.ink).lineLimit(1)
                Text(member.said).font(.footnote).foregroundStyle(member.tone(palette)).lineLimit(2)
                if let place = member.whereabouts {
                    HStack(spacing: 5) {
                        Image(systemName: member.computer == nil ? "folder.badge.gearshape" : "desktopcomputer").accessibilityHidden(true)
                        Text(place).lineLimit(1)
                    }
                    .font(.caption)
                    .foregroundStyle(palette.quiet)
                }
                if let pull = member.pullRequest, let url = URL(string: pull.url) {
                    Button { openURL(url) } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "arrow.triangle.pull").accessibilityHidden(true)
                            Text(pull.line).lineLimit(1)
                            Image(systemName: "arrow.up.right").font(.caption2.weight(.semibold)).accessibilityHidden(true)
                        }
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(palette.info)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                        .padding(.vertical, -8)
                    }
                    .buttonStyle(.target)
                    .accessibilityLabel("Pull request \(pull.line)")
                }
                if let steps = member.steps, !steps.isEmpty {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: Space.s) { ForEach(steps, content: action) }
                        VStack(alignment: .leading, spacing: 0) { ForEach(steps, content: action) }
                    }
                }
            }
        }
        .opacity(member.overviewGroup == "resolved" ? 0.7 : 1)
    }

    private func action(_ step: MobileNextStep) -> some View {
        Button { onStep(step) } label: {
            Text(step.label)
                .lineLimit(1)
                .fixedSize()
                .font(.footnote.weight(.semibold))
                .foregroundStyle(palette.ink)
                .padding(.horizontal, Space.m)
                .frame(minHeight: 32)
                .background(palette.ink.opacity(0.1), in: Capsule())
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.press)
        .accessibilityLabel("\(step.label), \(member.title)")
    }
}

/// How a thread under a coordinator stands, as one glyph.
struct MemberMark: View {
    var member: MobileMember
    @Environment(\.palette) private var palette

    var body: some View {
        switch member.overviewGroup {
        case "needs" where member.stuck == true: Image(systemName: "exclamationmark.circle.fill").font(.footnote).foregroundStyle(palette.danger)
        case "needs": StatusDot(kind: .needsYou)
        case "working" where member.online != false: RunningMark()
        case "review": Image(systemName: "arrow.triangle.pull").font(.footnote.weight(.semibold)).foregroundStyle(palette.info)
        case "resolved": Image(systemName: "checkmark").font(.caption.weight(.bold)).foregroundStyle(palette.quiet)
        default: Circle().fill(palette.quiet).frame(width: 8, height: 8)
        }
    }
}

extension MobileMember {
    func tone(_ palette: Palette) -> Color {
        stuck == true ? palette.danger : overviewGroup == "needs" ? palette.accent : palette.muted
    }
}

/// A few words edited on a page of their own inside a sheet.
struct TextPage: View {
    var title: String
    var text: String
    var placeholder: String
    var limit: Int
    var required = true
    /// Whether it is a name, which takes one line and is saved from the keyboard.
    var name = false
    var onSave: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var draft: String?
    @FocusState private var focused: Bool

    private var said: String { (draft ?? text).trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        List {
            TextField(placeholder, text: Binding(get: { draft ?? text }, set: { draft = String($0.prefix(limit)) }), axis: name ? .horizontal : .vertical)
                .lineLimit(name ? 1...1 : 3...12)
                .submitLabel(name ? .done : .return)
                .onSubmit { if saves { save() } }
                .focused($focused)
                .sheetRow()
        }
        .sheetPage(title, palette: palette)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Save", action: save).disabled(!saves)
            }
        }
        .onAppear { focused = true }
    }

    private var saves: Bool { said != text && !(required && said.isEmpty) }

    private func save() {
        onSave(said)
        dismiss()
    }
}

/// What a coordinator's new threads run on: a model, and how hard it thinks.
private struct ThreadModelPage: View {
    var catalog: EngineCatalog
    var chosen: MobileThreadModel
    var favorites: [EngineModel]
    var onPick: (String, String, String?) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        let engine = chosen.engine ?? ""
        let efforts = catalog.efforts(engine, model: chosen.model, coordinating: false)
        let headings = catalog.library(engine: engine, locked: false).filter { !$0.models.isEmpty }
        List {
            if !efforts.isEmpty {
                Section {
                    Picker("Effort", selection: Binding(get: { chosen.effort ?? "" }, set: { onPick(engine, chosen.model, $0) })) {
                        ForEach(efforts, id: \.id) { Text($0.label).tag($0.id) }
                    }
                    .foregroundStyle(palette.ink)
                    .sheetRow()
                }
            }
            let pinned = EngineCatalog.favorites(favorites, in: headings)
            if !pinned.isEmpty {
                Section {
                    ForEach(pinned, id: \.spec.id) { pin in
                        OptionRow(label: pin.spec.label, detail: pin.spec.description, selected: pin.engine == engine && pin.spec.id == chosen.model) { onPick(pin.engine, pin.spec.id, nil) }
                    }
                } header: {
                    SectionLabel("Favorites")
                }
            }
            ForEach(headings, id: \.key) { heading in
                Section {
                    ForEach(heading.models, id: \.id) { spec in
                        OptionRow(label: spec.label, detail: spec.description, selected: heading.engine == engine && spec.id == chosen.model) { onPick(heading.engine, spec.id, nil) }
                    }
                } header: {
                    SectionLabel(heading.label)
                }
            }
        }
        .sheetPage("Threads Run On", palette: palette)
    }
}

/// What a coordinator and its threads spent, by model and by thread.
private struct SpendPage: View {
    var catalog: EngineCatalog
    var usage: MobileCoordinationUsage
    @Environment(\.palette) private var palette

    var body: some View {
        List {
            Section {
                LabeledContent("Total", value: Format.tokens(usage.total)).foregroundStyle(palette.ink).sheetRow()
                LabeledContent("This coordinator", value: Format.tokens(usage.own)).foregroundStyle(palette.ink).sheetRow()
            }
            Section {
                ForEach(usage.models, id: \.key) { spend in
                    VStack(alignment: .leading, spacing: 8) {
                        LabeledContent(catalog.model(spend.engine, spend.model)?.label ?? spend.model, value: Format.tokens(spend.tokens)).foregroundStyle(palette.ink)
                        UsageBar(share: share(spend.tokens), warns: false)
                    }
                    .sheetRow()
                    .accessibilityElement(children: .combine)
                    .accessibilityValue("\(share(spend.tokens))%")
                }
            } header: {
                SectionLabel("By model")
            }
            if !usage.threads.isEmpty {
                Section {
                    ForEach(usage.threads) { spend in
                        LabeledContent(spend.title, value: Format.tokens(spend.tokens)).foregroundStyle(palette.ink).lineLimit(1).sheetRow()
                    }
                } header: {
                    SectionLabel("By thread")
                }
            }
        }
        .sheetPage("Usage", palette: palette)
    }

    private func share(_ tokens: Int) -> Int {
        usage.total > 0 ? Int((Double(tokens) / Double(usage.total) * 100).rounded()) : 0
    }
}

private extension MobileModelSpend {
    var key: String { "\(engine):\(model)" }
}

/// The checkouts a coordinator's threads work in, each deleted once nothing runs there.
private struct MemberWorktreesPage: View {
    var model: PhoneModel
    var threadId: String
    @Environment(\.palette) private var palette
    @State private var deleting: MobileMemberWorktree?

    private var worktrees: [MobileMemberWorktree] {
        model.view.thread.flatMap { $0.id == threadId ? $0.coordination?.worktrees : nil } ?? []
    }

    var body: some View {
        List {
            if worktrees.isEmpty { Text("No worktrees left.").foregroundStyle(palette.muted).listRowBackground(Color.clear) }
            ForEach(worktrees) { worktree in
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(worktree.name).foregroundStyle(palette.ink)
                        Text(worktree.deleting ? "Deleting…" : ([worktree.branch].compactMap { $0 } + worktree.threads).joined(separator: " · ")).font(.footnote).foregroundStyle(palette.muted).lineLimit(2)
                    }
                    Spacer(minLength: 8)
                    if worktree.deleting {
                        Spinner(size: 15)
                    } else {
                        Button { deleting = worktree } label: {
                            Image(systemName: "trash").foregroundStyle(worktree.busy ? palette.quiet : palette.danger).frame(width: 44, height: 44).contentShape(Rectangle())
                        }
                        .buttonStyle(.target)
                        .disabled(worktree.busy)
                        .accessibilityLabel("Delete \(worktree.name)")
                        .accessibilityHint(worktree.busy ? "Wait for its threads to finish" : "")
                    }
                }
                .sheetRow()
            }
        }
        .sheetPage("Worktrees", palette: palette)
        .animation(.glide, value: worktrees)
        .confirmationDialog("Delete \(deleting?.name ?? "worktree")?", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), titleVisibility: .visible, presenting: deleting) { worktree in
            Button("Delete Worktree", role: .destructive) { model.send(.worktreeDelete(worktreeId: worktree.id)) }
        } message: { worktree in
            Text("The branch and thread history stay, and uncommitted changes are saved as a commit. \(worktree.threads.count == 1 ? "Its thread returns" : "Its threads return") to the project folder. Git-ignored files are deleted.")
        }
    }
}

/// Moves a thread under a coordinator, or out from under the one it has.
struct MoveUnderMenu: View {
    /// The computer the thread is listed on, whose coordinators can take it.
    var computer: PhoneConnection
    var threadId: String
    var leadId: String?
    var lead: String?
    /// Whether a paired computer holds it, whose coordinators are not listed here.
    var elsewhere = false

    var body: some View {
        let leads = elsewhere ? [] : computer.threads.groups.flatMap(\.threads).filter { $0.coordinator == true && $0.id != threadId }
        if !leads.isEmpty {
            Menu {
                ForEach(leads) { item in
                    Button { computer.send(.taskSetCoordinator(taskId: threadId, coordinatorId: item.id)) } label: {
                        if item.id == leadId { Label(item.title, systemImage: "checkmark") } else { Text(item.title) }
                    }
                }
            } label: {
                Label("Move Under", systemImage: "arrow.turn.down.right")
            }
        }
        if let lead {
            Button { computer.send(.taskSetCoordinator(taskId: threadId, coordinatorId: nil)) } label: { Label("Move Out of \(lead)", systemImage: "arrow.turn.up.left") }
        }
    }
}

extension View {
    /// Asks before a coordinator is stopped with every thread under it.
    func stopAllConfirmation(_ title: String, isPresented: Binding<Bool>, onStop: @escaping () -> Void) -> some View {
        confirmationDialog("Stop \(title.isEmpty ? "this coordinator" : title) and every thread under it?", isPresented: isPresented, titleVisibility: .visible) {
            Button("Stop All", role: .destructive, action: onStop)
        } message: {
            Text("Every run, background task and usage-limit wait under it ends now.")
        }
    }
}
