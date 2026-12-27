import SwiftUI

/// The thread this phone has open, the draft of its next one, or the thread it is waiting for.
struct ThreadScreen: View {
    var model: PhoneModel
    @Environment(\.palette) private var palette
    @State private var sheet: ThreadSheet?
    @State private var archiving: ArchiveAsk?
    /// The coordinator Stop All was asked for, until the user confirms or lets it go.
    @State private var stopping: StopAllAsk?
    @State private var width: CGFloat = 0

    enum ThreadSheet: String, Identifiable {
        case location, rename, find, project, startIn, members, place, background, addProject, usage, branch, review, automation, startBranch
        var id: String { rawValue }
    }

    /// Whether what the computer shows this phone is what it asked for: never while that is still on
    /// its way, nor once the computer turned it down, when it still shows what was there before.
    private var settled: Bool { !model.pending && model.missed == nil }
    private var thread: MobileThreadView? { settled ? model.view.thread : model.recalled }
    private var draft: MobileDraftView? { settled && model.view.thread == nil ? model.view.draft : nil }

    /// Whether this is Home, opened or on its way.
    private var atHome: Bool { model.isHome(settled ? model.view.thread?.id : (model.opening ?? model.missed)?.want) }

    private var title: String {
        if atHome { return MobileHome.title }
        if model.pending, let opening = model.opening { return opening.title }
        if let missed = model.missed { return missed.title }
        if let thread = model.view.thread { return thread.title.isEmpty ? "Untitled thread" : thread.title }
        if model.view.draft != nil { return "New thread" }
        return "Opening"
    }

    /// The bar's second line. The outer optional is whether there is a line at all; the inner is the project.
    private var project: String?? {
        if model.pending, let opening = model.opening { return .some(opening.project) }
        if let missed = model.missed { return .some(missed.project) }
        if let thread = model.view.thread { return .some(thread.projectName) }
        if let draft = model.view.draft { return .some(draft.projectName) }
        return nil
    }

    /// The bar's second line: where the thread works, and the line to the computer when it is down.
    private var subtitle: String? {
        var parts: [String] = []
        if atHome { if let computer = model.state.computerName { parts.append(computer) } } else if let project { parts.append(project ?? "No project") }
        if let computer = thread?.computer { parts.append(computer) }
        if let thread, thread.location != .local { parts.append(Format.locationLabel(thread.location)) }
        if model.state.connection != .live { parts.append(model.state.connection.label) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    var body: some View {
        content
            .screenBackground(palette)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
            .notice(model)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .titleMenu(settled ? thread : nil) { titleMenu($0) }
            .toolbar {
                BarTitle(title: title, subtitle: subtitle, room: max(120, width - 236))
                if settled, let thread, PanelMenu.offered(thread) {
                    ToolbarItem(placement: .topBarTrailing) { PanelMenu(model: model, thread: thread, onAutomation: { sheet = .automation }, onBackground: { sheet = .background }) }
                }
                if atHome {
                    if let thread, settled, !thread.messages.isEmpty {
                        if #available(iOS 26, *) { ToolbarSpacer(.fixed, placement: .topBarTrailing) }
                        ToolbarItem(placement: .topBarTrailing) { startFreshButton }
                    }
                } else if let thread, thread.computer == nil, thread.beside == nil {
                    ToolbarItem(placement: .topBarTrailing) { newThreadButton(thread) }
                }
            }
            .sheet(item: $sheet) { which in sheetView(which) }
            .archiveConfirmation($archiving, restorable: model.view.archived != nil) { asked in
                if model.view.thread?.id == asked.id { model.archive(asked.id, leaving: true) }
            }
            .stopAllConfirmation(stopping?.title ?? "", isPresented: Binding(get: { stopping != nil }, set: { if !$0 { stopping = nil } })) { [stopping] in
                if let stopping, model.view.thread?.id == stopping.id { model.send(.stopAll(stopping.id)) }
            }
            .onAppear { model.readUsage(within: 15 * 60) }
            .onChange(of: model.view.thread?.status) { was, now in
                if was == "running", now != "running" {
                    model.readUsage(within: 30)
                    model.readPullRequest(within: 0)
                }
            }
            .onChange(of: model.view.thread?.id, initial: true) { model.readPullRequest(within: 60) }
            .onChange(of: model.current) { was, _ in
                if let sheet, !fits(sheet, was: was) { self.sheet = nil }
                if let archiving, archiving.id != model.view.thread?.id { self.archiving = nil }
                if let stopping, stopping.id != model.view.thread?.id { self.stopping = nil }
            }
    }

    private var startFreshButton: some View {
        Button("Start Fresh") { model.send(.homeStartFresh()) }
            .tint(palette.ink)
            .accessibilityHint("Empties the conversation. Its threads carry on, and it can be undone.")
    }

    /// A new thread where this one works: its project and its worktree.
    private func newThreadButton(_ thread: MobileThreadView) -> some View {
        Button {
            model.newThread(projectId: thread.projectId, project: thread.projectName, worktreeId: thread.worktreeId)
        } label: {
            Label("New Thread", systemImage: "square.and.pencil")
        }
        .tint(palette.ink)
        .disabled(thread.location == .creating || thread.location == .releasing)
    }

    /// The thread as a document: what changes it as a whole, behind its title, as Apple's document menus hold them.
    @ViewBuilder private func titleMenu(_ thread: MobileThreadView) -> some View {
        if thread.beside != nil {
            Button(role: .destructive) { model.closeSideChat() } label: { Label("Close Side Chat", systemImage: "xmark") }
        } else if atHome {
            homeMenu(thread)
        } else {
            threadMenu(thread)
        }
    }

    /// Home stays where and what it is, so its menu holds only what acts on its conversation and its threads.
    @ViewBuilder private func homeMenu(_ thread: MobileThreadView) -> some View {
        Section {
            compactButton(thread)
            findButton
            if let coordination = thread.coordination { muteButton(thread, coordination) }
        }
        Section { stopAllButton(thread) }
    }

    @ViewBuilder private func compactButton(_ thread: MobileThreadView) -> some View {
        if let offers = thread.offers {
            Button { model.send(.compact(thread.id)) } label: {
                Label("Compact", systemImage: "arrow.down.right.and.arrow.up.left")
                if let context = thread.context { Text("Context \(context.share)% full") }
            }
            .disabled(!offers.compact)
        }
    }

    @ViewBuilder private var findButton: some View {
        if model.view.settings != nil {
            Button { sheet = .find } label: { Label("Find in Thread…", systemImage: "magnifyingglass") }
        }
    }

    private func muteButton(_ thread: MobileThreadView, _ coordination: MobileCoordination) -> some View {
        Button { model.send(.coordinationSetMuted(taskId: thread.id, muted: !coordination.muted)) } label: {
            Label(coordination.muted ? "Unmute Notifications" : "Mute Notifications", systemImage: coordination.muted ? "bell" : "bell.slash")
        }
    }

    @ViewBuilder private func stopAllButton(_ thread: MobileThreadView) -> some View {
        if let stoppable = thread.stoppable {
            Button(role: .destructive) {
                stopping = StopAllAsk(id: thread.id, title: thread.title.isEmpty ? "Untitled thread" : thread.title)
            } label: {
                Label("Stop All…", systemImage: "stop.circle")
                if !stoppable { Text("Nothing is running") }
            }
            .disabled(!stoppable)
        }
    }

    @ViewBuilder private func threadMenu(_ thread: MobileThreadView) -> some View {
        let inProject = thread.projectId != nil
        let moving = thread.location == .creating || thread.location == .releasing
        let busy = thread.status == "running" || thread.status == "awaiting-approval"
        let roles = model.catalog.roles
        let role = thread.role ?? (thread.settings.coordinating == true ? "coordinator" : nil)
        if thread.reviewable {
            Section {
                if thread.offers != nil {
                    Button { sheet = .branch } label: {
                        Label("Branch", systemImage: "arrow.triangle.branch")
                        Text(thread.changes?.branch ?? "None checked out")
                    }
                    .disabled(moving || busy)
                }
                if let pull = model.pullRequest(thread), let url = URL(string: pull.url) {
                    Link(destination: url) {
                        Label("Pull Request #\(Int(pull.number))", systemImage: "arrow.triangle.pull")
                        Text(pull.standing)
                    }
                }
            }
        }
        if let offers = thread.offers {
            Section {
                if offers.review {
                    Button { sheet = .review } label: { Label("Review Changes…", systemImage: "checklist") }
                }
                compactButton(thread)
            }
        }
        Section {
            findButton
            Button { sheet = .rename } label: { Label("Rename…", systemImage: "pencil") }
            Button { UIPasteboard.general.string = MessageLink.thread(thread.id, title: thread.title.isEmpty ? "Untitled thread" : thread.title) } label: { Label("Copy Link", systemImage: "link") }
            if inProject, thread.computer == nil {
                Button { sheet = .location } label: {
                    Label("Move…", systemImage: "folder")
                    Text(Format.locationLabel(thread.location))
                }
                .disabled(moving)
            }
            if thread.computer == nil, inProject {
                Menu {
                    Button { model.send(.fork(thread.id, worktree: false)) } label: { Label("Here", systemImage: "folder") }
                    Button { model.send(.fork(thread.id, worktree: true)) } label: { Label("In a New Worktree", systemImage: "folder.badge.plus") }.disabled(moving)
                } label: {
                    Label("Fork", systemImage: "arrow.branch")
                }
            } else if thread.computer == nil {
                Button { model.send(.fork(thread.id, worktree: false)) } label: { Label("Fork", systemImage: "arrow.branch") }
            }
        }
        Section {
            Picker(selection: Binding(get: { role ?? "" }, set: { model.send(.setRole(thread.id, role: $0.isEmpty ? nil : $0)) })) {
                ForEach(roles) { Text($0.label).tag($0.id) }
                Text("None").tag("")
            } label: {
                Label("Role", systemImage: "person.2")
                Text(role.map { id in roles.first { $0.id == id }?.label ?? id.capitalized } ?? "None")
            }
            .pickerStyle(.menu)
            if let coordination = thread.coordination {
                muteButton(thread, coordination)
            } else {
                MoveUnderMenu(model: model, threadId: thread.id, leadId: thread.place?.lead?.id, lead: thread.place?.lead?.title, elsewhere: thread.computer != nil)
            }
        }
        Section {
            if role == "coordinator" { stopAllButton(thread) }
            Button(role: .destructive) {
                archiving = ArchiveAsk(id: thread.id, title: thread.title, running: thread.status == "running" || thread.status == "awaiting-approval")
            } label: {
                Label("Archive…", systemImage: "archivebox")
            }
        }
    }

    @ViewBuilder private var content: some View {
        if let thread {
            VStack(spacing: 0) {
                if let source = thread.beside {
                    BesideStrip(title: source.title) { model.openThread(source.id, title: source.title, project: thread.projectName) }
                }
                if atHome {
                    if model.view.home?.undoable == true, !blank(thread) { FreshStrip { model.send(.homeUndo()) } }
                } else if thread.settings.coordinating == true, let members = thread.members {
                    CoordinatorStrip(members: members) { sheet = .members }
                } else if let place = thread.place, !model.isHome(place.lead?.id) {
                    PlaceStrip(place: place) { sheet = .place }
                }
                if let background = thread.background, background.contains(where: \.live) {
                    BackgroundStrip(items: background) { sheet = .background }
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
                ZStack {
                    if atHome, let home = model.view.home, blank(thread) {
                        HomeWelcome(home: home) { model.send(.homeUndo()) }
                    } else {
                        ConversationView(thread: thread, model: model)
                    }
                }
                    .bottomBar {
                        VStack(spacing: 0) {
                            if let approval = thread.approval {
                                ApprovalCard(approval: approval, engine: thread.settings.engine, refused: model.state.returned?.command.kind == .runDecide ? model.state.returned?.requestId : nil) { allow in
                                    model.send(.decide(approval, allow: allow))
                                }
                                .id(approval.approvalId)
                                .fitsShortScreens()
                                .transition(.move(edge: .bottom).combined(with: .opacity))
                            } else if let site = thread.site {
                                SiteCard(site: site, refused: refused(.browserDecide), failure: model.view.error) { model.send(.decide(site, allow: $0)) }
                                    .id(site.approvalId)
                                    .fitsShortScreens()
                                    .transition(.move(edge: .bottom).combined(with: .opacity))
                            } else if let decisions = thread.decisions, let decision = decisions.first {
                                DecisionCard(decision: decision, count: decisions.count, refused: refused(.decisionAnswer), failure: model.view.error) { answer in
                                    model.send(.answerDecision(decision, answer: answer))
                                }
                                .id("\(decision.taskId):\(decision.id)")
                                .fitsShortScreens()
                                .transition(.move(edge: .bottom).combined(with: .opacity))
                            } else if !thread.suggested.isEmpty {
                                SuggestionsCard(suggestions: thread.suggested, refused: refused(.proposalStart), failure: model.view.error, onStart: { ids in
                                    for batch in thread.batches(ids) { model.send(.startSuggestions(thread.id, batch)) }
                                }, onDismiss: thread.requests == nil ? nil : { ids in
                                    for batch in thread.batches(ids) { model.send(.dismissSuggestions(thread.id, batch)) }
                                })
                                .id(thread.id)
                                .fitsShortScreens()
                                .transition(.move(edge: .bottom).combined(with: .opacity))
                            }
                            if let stop = thread.memoryStop {
                                MemoryStopCard(stop: stop, refused: refused(.resourceResume), failure: model.view.error) { model.send(.resumeMemoryStop(thread.id)) }
                                    .id(thread.id)
                                    .fitsShortScreens()
                                    .transition(.move(edge: .bottom).combined(with: .opacity))
                            }
                            if let limit = thread.limit {
                                LimitRow(pause: limit, refused: refused(.limitResume) ?? refused(.limitCancel), failure: model.view.error, onResume: { model.send(.resumeLimit(thread.id)) }, onCancel: { model.send(.cancelLimit(thread.id)) })
                                    .id("\(thread.id):\(limit.window):\(limit.resetsAt)")
                                    .transition(.move(edge: .bottom).combined(with: .opacity))
                            }
                            if let goal = thread.goal {
                                GoalRow(goal: goal, refused: refused(.taskSend), failure: model.view.error) { model.send(.clearGoal(thread.id)) }
                                    .id(thread.id)
                                    .transition(.move(edge: .bottom).combined(with: .opacity))
                            }
                            if let context = thread.context, context.share >= nearLimitShare, thread.offers?.compact == true {
                                ContextRow(context: context) { model.send(.compact(thread.id)) }
                                    .id(thread.id)
                                    .transition(.move(edge: .bottom).combined(with: .opacity))
                            }
                            ComposerView(model: model, draftKey: thread.id, running: thread.status == "running" || thread.status == "awaiting-approval", settings: thread.settings, question: thread.question, returned: returned(for: thread.id), onSend: { model.send(.message(thread.id, text: $0, $1)) }, onSteer: { model.send(.message(thread.id, text: $0, $1, steer: true)) }, onStop: { model.send(.cancel(thread.id)) }, onAnswer: { question, text in model.send(.answer(thread.id, question: question, text: text)) }, onDismiss: { model.send(.dismiss(thread.id, question: $0)) }, quick: QuickSettings(locked: thread.status == "running" || thread.status == "awaiting-approval", onPolicy: { model.send(.setPolicy(thread.id, policy: $0)) }, onModel: { model.send(.setModel(thread.id, engine: $0, model: $1)) }, onEffort: { model.send(.setEffort(thread.id, engine: $0, effort: $1)) }, onFastMode: { model.send(.setFastMode(thread.id, fastMode: $0)) }, onUsage: { sheet = .usage }), commandScope: PhoneModel.CommandScope(taskId: thread.id, checkout: "\(thread.computer ?? "")|\(thread.worktreeId ?? thread.projectId ?? "")", engine: thread.settings.engine), placeholder: atHome ? "Ask Home to do anything" : nil)
                                .id(thread.id)
                        }
                    }
            }
            .animation(.glide, value: thread.approval?.approvalId)
            .animation(.glide, value: thread.decisions?.first?.id)
            .animation(.glide, value: thread.site?.approvalId)
            .animation(.glide, value: thread.memoryStop == nil)
            .animation(.glide, value: thread.suggested.isEmpty)
            .animation(.glide, value: thread.limit == nil)
            .animation(.glide, value: thread.goal == nil)
            .animation(.glide, value: thread.offers?.compact)
            .animation(.glide, value: thread.background?.contains(where: \.live) == true)
        } else if let draft {
            VStack(spacing: 0) {
                if let words = draft.starting ?? model.startingWords {
                    DraftStarting(words: words, waiting: !model.live)
                } else {
                    DraftWelcome(engine: model.catalog.engineLabel(draft.settings.engine), computer: model.state.computerName, project: draft.projectName, recent: recent(in: draft.projectId)) { thread in
                        model.openThread(thread.id, title: thread.title, project: thread.projectName)
                    }
                }
                ComposerView(model: model, draftKey: "draft", running: false, settings: draft.settings, question: nil, returned: draftReturned, onSend: { model.sendDraft($0, $1) }, onSteer: nil, onStop: nil, onAnswer: nil, onDismiss: nil, quick: QuickSettings(locked: false, onPolicy: { model.send(.setPolicy(nil, policy: $0)) }, onModel: { model.send(.setModel(nil, engine: $0, model: $1)) }, onEffort: { model.send(.setEffort(nil, engine: $0, effort: $1)) }, onFastMode: { model.send(.setFastMode(nil, fastMode: $0)) }, onUsage: { sheet = .usage }), commandScope: PhoneModel.CommandScope(taskId: nil, checkout: "|\(draft.projectId ?? "")", engine: draft.settings.engine)) {
                    StartOptions(draft: draft, branches: model.state.panels, onPickProject: { sheet = .project }, onPickPlace: { sheet = .startIn }, onPickBranch: { sheet = .startBranch }, onCoordinate: { model.send(.setCoordinator(nil, $0)) })
                }
            }
        } else if let missed = model.missed {
            VStack(spacing: Space.xl) {
                VStack(spacing: 6) {
                    Text("Couldn't open the thread").font(.title3.weight(.semibold)).foregroundStyle(palette.ink)
                    Text(model.missedReason ?? "Your computer didn't answer.").font(.subheadline).foregroundStyle(palette.muted).multilineTextAlignment(.center)
                }
                Button { model.retryMissed() } label: {
                    ActionLabel(title: "Try Again", symbol: "arrow.clockwise").frame(maxWidth: 200)
                }
                .buttonStyle(.press)
                .accessibilityLabel("Try opening \(missed.title) again")
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            HStack(spacing: Space.s) {
                Spinner(size: 14, color: palette.muted)
                Text("Opening the thread").font(.subheadline).foregroundStyle(palette.muted).shimmer(palette.ink)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.updatesFrequently)
        }
    }

    /// Whether nothing has been said in it, nor is about to be.
    private func blank(_ thread: MobileThreadView) -> Bool {
        thread.messages.isEmpty && thread.omitted == 0 && thread.streamingTail == nil && thread.queued.isEmpty && thread.status == "idle" && thread.loading != true
    }

    private var projects: [MobileProjectGroup] { model.view.groups.filter { $0.projectId != nil } }

    /// The threads last active where a draft is about to start, newest first.
    private func recent(in projectId: String?) -> [MobileThreadEntry] {
        let threads = model.view.groups.first { $0.projectId == projectId }?.threads ?? []
        return Array(threads.sorted { $0.lastActivityAt > $1.lastActivityAt }.prefix(4))
    }

    /// The request the computer last turned down, when it was a command of this type.
    private func refused(_ kind: PhoneCommand.Kind) -> String? {
        model.state.returned?.command.kind == kind ? model.state.returned?.requestId : nil
    }

    /// What the computer turned down here: a message's words, or the question it answered or dismissed.
    private func returned(for taskId: String) -> ComposerReturned? {
        guard let returned = model.state.returned, returned.command.taskId == taskId else { return nil }
        if returned.command.kind == .attachmentsSend { return .init(id: returned.requestId, text: returned.command.text ?? "", answer: nil) }
        if returned.command.kind == .taskSend, let text = returned.command.text { return .init(id: returned.requestId, text: text, answer: nil) }
        if returned.command.kind == .questionAnswer || returned.command.kind == .questionDismiss { return .init(id: returned.requestId, text: nil, answer: returned.command.questionId) }
        return nil
    }

    /// A new thread's words the computer turned down, such as while the last send from it was still starting.
    private var draftReturned: ComposerReturned? {
        guard let returned = model.state.returned, returned.command.taskId == nil else { return nil }
        if returned.command.kind == .attachmentsSend { return .init(id: returned.requestId, text: returned.command.text ?? "", answer: nil) }
        let text = returned.command.kind == .viewSetPrompt ? returned.command.json["prompt"]?.stringValue : returned.command.kind == .taskSend ? returned.command.text : nil
        return text.map { .init(id: returned.requestId, text: $0, answer: nil) }
    }

    /// Whether what a sheet acts on is still open: a thread's own sheets need the very thread they opened on, a draft's a draft.
    private func fits(_ sheet: ThreadSheet, was: String) -> Bool {
        switch sheet {
        case .location, .rename, .find, .members, .place, .background, .branch, .review, .automation: model.view.thread?.id == was
        case .project, .startIn, .startBranch: model.view.draft != nil && model.view.thread == nil
        case .addProject, .usage: true
        }
    }

    @ViewBuilder private func sheetView(_ which: ThreadSheet) -> some View {
        switch which {
        case .location:
            if let thread = model.view.thread {
                LocationSheet(thread: thread) { model.send(.moveWorktree(thread.id, destination: $0)) }
            }
        case .rename:
            if let thread = model.view.thread {
                RenameSheet(title: thread.title) { model.send(.rename(thread.id, title: $0)) }
            }
        case .find:
            if let thread = model.view.thread {
                FindSheet(model: model, taskId: thread.id, engine: thread.settings.engine)
            }
        case .project:
            if let draft = model.view.draft {
                ProjectSheet(projects: projects, selected: draft.projectId, none: "No project", label: "Start in", onAddProject: { reopen(.addProject) }) { projectId in
                    if projectId != draft.projectId { model.newThread(projectId: projectId, project: projects.first { $0.projectId == projectId }?.name) }
                }
            }
        case .addProject:
            AddProjectSheet(model: model)
        case .usage:
            UsageSheet(model: model, spends: Set(model.view.usage?.composer?.spends ?? []), thread: model.view.thread)
        case .members:
            if let thread = model.view.thread {
                CoordinatorSheet(model: model, thread: thread)
            }
        case .place:
            if let thread = model.view.thread, let place = thread.place {
                PlaceSheet(place: place, onLead: place.lead?.id.map { id in { model.openThread(id, title: place.lead?.title ?? "", project: thread.projectName) } })
            }
        case .background:
            if let thread = model.view.thread {
                BackgroundSheet(taskId: thread.id, items: thread.background ?? [], connection: model.connection, opens: model.state.panels) { model.send(.stopProcess(thread.id, processId: $0)) }
            }
        case .branch:
            if let thread = model.view.thread {
                BranchSheet(model: model, taskId: thread.id, title: "Branch") { name, create in
                    if create || name != thread.changes?.branch { model.send(.checkout(thread.id, branch: name, create: create)) }
                }
            }
        case .startBranch:
            if let draft = model.view.draft {
                BranchSheet(model: model, taskId: nil, title: "Start From", chosen: draft.branch) { name, create in
                    model.send(.checkout(nil, branch: name, create: create))
                }
            }
        case .review:
            if let thread = model.view.thread {
                ReviewSheet(model: model, taskId: thread.id, engine: model.catalog.engineLabel(thread.settings.engine)) { model.send(.review(thread.id, $0)) }
            }
        case .automation:
            if let thread = model.view.thread {
                AutomationSheet(automation: thread.automation, onSave: { model.send(.automationSave(taskId: thread.id, draft: $0)) }, onUpdate: { model.send(.automationUpdate(taskId: thread.id, patch: $0)) }, onRun: { model.send(.automationRunNow(taskId: thread.id)) }, onRemove: { model.send(.automationDelete(taskId: thread.id)) })
            }
        case .startIn:
            if let draft = model.view.draft {
                StartInSheet(draft: draft, onSetWorktree: { model.send(.setWorktree($0)) }, onStartIn: { worktreeId in
                    model.newThread(projectId: draft.projectId, project: draft.projectName, worktreeId: worktreeId)
                })
            }
        }
    }

    /// One sheet hands over to the next once it has gone.
    private func reopen(_ next: ThreadSheet) {
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(350))
            sheet = next
        }
    }
}

/// A new thread's first message on its way: sent, with its thread yet to start on the computer.
private struct DraftStarting: View {
    var words: String
    /// The line is down, so the message has yet to reach the computer.
    var waiting: Bool

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                MessageView(message: MobileMessage(kind: "user", text: words, at: 0), answer: false)
                WorkingLine(label: waiting ? "Waiting for your computer" : "Starting")
            }
            .padding(.horizontal, Space.page)
            .padding(.top, Space.m)
            .padding(.bottom, Space.l)
        }
        .defaultScrollAnchor(.top, for: .alignment)
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(.bottom, for: .sizeChanges)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// A coordinator the user asked to stop with everything under it.
private struct StopAllAsk: Identifiable, Equatable {
    var id: String
    var title: String
}

/// The empty page above a new thread's composer: where it starts, and with whom.
struct DraftWelcome: View {
    var engine: String
    var computer: String?
    var project: String?
    var recent: [MobileThreadEntry]
    var onOpen: (MobileThreadEntry) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        ViewThatFits(in: .vertical) {
            if !recent.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    recents
                    Spacer(minLength: Space.xl)
                    heading
                }
            }
            VStack(alignment: .leading, spacing: 0) {
                Spacer(minLength: 0)
                heading
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
        .padding(.horizontal, Space.page)
        .padding(.bottom, Space.l)
    }

    private var heading: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("What should \(engine) work on?")
                .font(.title.weight(.semibold))
                .tracking(-0.4)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            Label(computer.map { "Runs on \($0)" } ?? "Runs on your computer", systemImage: "desktopcomputer")
                .font(.subheadline)
                .foregroundStyle(palette.muted)
        }
        .accessibilityElement(children: .combine)
    }

    /// The threads last active here, each a tap away, so a thread already on the subject is picked up rather than started again.
    private var recents: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(project.map { "Recent in \($0)" } ?? "Recent")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(palette.mutedStrong)
                .padding(.top, Space.l)
                .padding(.bottom, Space.xs)
                .accessibilityAddTraits(.isHeader)
            ForEach(recent) { thread in
                Button { onOpen(thread) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: Space.s) {
                        Text(thread.title.isEmpty ? "Untitled thread" : thread.title)
                            .font(.body)
                            .foregroundStyle(palette.inkSoft)
                            .lineLimit(1)
                        Spacer(minLength: 0)
                        Text(Format.relativeTime(thread.lastActivityAt, now: Date()))
                            .font(.footnote.monospacedDigit())
                            .foregroundStyle(palette.muted)
                    }
                    .frame(minHeight: 46)
                }
                .buttonStyle(RowPress())
                if thread.id != recent.last?.id { palette.lineSoft.frame(height: 1) }
            }
        }
    }
}

/// Where a draft starts: which project, and within it which checkout.
struct StartOptions: View {
    var draft: MobileDraftView
    /// Whether the computer takes a branch to start from.
    var branches: Bool
    var onPickProject: () -> Void
    var onPickPlace: () -> Void
    var onPickBranch: () -> Void
    var onCoordinate: (Bool) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        let fresh = draft.worktree && draft.worktreeName == nil
        let local = !draft.worktree && draft.worktreeName == nil
        let choosing = draft.canWorktree || !draft.worktrees.isEmpty || draft.worktreeName != nil
        let coordinating = draft.settings.coordinating == true
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Space.s) {
                chip(draft.projectName ?? "No project", symbol: "folder", chosen: false, menu: true, action: onPickProject)
                    .accessibilityLabel("Project: \(draft.projectName ?? "None")")
                if draft.projectId != nil, choosing {
                    chip(draft.worktreeName ?? (fresh ? "New worktree" : "Local"), symbol: local ? "laptopcomputer" : "folder.badge.gearshape", chosen: !local, menu: true, action: onPickPlace)
                        .accessibilityLabel("Start in: \(draft.worktreeName ?? (fresh ? "New worktree" : "Local"))")
                }
                if draft.projectId != nil, draft.canWorktree, draft.worktreeName == nil, branches {
                    chip(draft.branch ?? "Current branch", symbol: "arrow.triangle.branch", chosen: draft.branch != nil, menu: true, action: onPickBranch)
                        .accessibilityLabel("Start from: \(draft.branch ?? "The current branch")")
                }
                chip("Coordinate", symbol: "person.2", chosen: coordinating, menu: false) { onCoordinate(!coordinating) }
                    .accessibilityAddTraits(coordinating ? [.isSelected] : [])
                    .accessibilityHint("A coordinator starts and steers threads of its own")
            }
            .padding(.horizontal, Space.card)
        }
        .mask(HStack(spacing: 0) {
            LinearGradient(colors: [.clear, .black], startPoint: .leading, endPoint: .trailing).frame(width: 8)
            Color.black
            LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing).frame(width: 24)
        })
        .padding(.bottom, Space.xs)
    }

    private func chip(_ label: String, symbol: String, chosen: Bool, menu: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: symbol).font(.caption.weight(.semibold))
                Text(label).lineLimit(1)
                if menu { Image(systemName: "chevron.down").font(.caption2.weight(.bold)).opacity(0.6) }
            }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(chosen ? palette.accent : palette.inkDim)
            .padding(.horizontal, Space.m)
            .frame(height: 34)
            .background(chosen ? palette.accentChip : palette.surface, in: Capsule())
            .overlay(Capsule().strokeBorder(chosen ? palette.accentLine : palette.lineSoft))
            .frame(minHeight: 44)
            .contentShape(Rectangle())
            .animation(.touch, value: chosen)
        }
        .buttonStyle(.press)
    }
}

/// The one thing a phone is most often picked up for. Both answers are full-width, and one tap
/// decides: the chosen answer spins and both are disabled until the computer takes the card away.
struct ApprovalCard: View {
    var approval: MobileApproval
    var engine: String
    var refused: String?
    var onDecide: (Bool) -> Void
    @State private var decided: Bool?
    @State private var released: String?
    @State private var detailOpen: Bool

    init(approval: MobileApproval, engine: String, refused: String?, onDecide: @escaping (Bool) -> Void) {
        self.approval = approval
        self.engine = engine
        self.refused = refused
        self.onDecide = onDecide
        _detailOpen = State(initialValue: Format.glanceable(ApprovalPreview(detail: approval.detail).plain))
        _released = State(initialValue: refused)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            CardHead(symbol: "hand.raised.fill", caption: approval.from.map { "\($0) · Needs your approval" } ?? "Needs your approval", title: approval.title, detail: approval.description)
            if !approval.detail.isEmpty {
                let preview = ApprovalPreview(detail: approval.detail)
                Disclosure(label: preview.subject ?? ToolNames.label(approval.toolName), symbol: ToolNames.family(engine: engine, approval.toolName).symbol, open: $detailOpen) {
                    ApprovalPreviewView(preview: preview)
                }
            }
            HStack(spacing: 10) {
                decision(allow: false)
                decision(allow: true)
            }
            .padding(.top, 2)
        }
        .modifier(CardFrame())
        .sensoryFeedback(trigger: decided) { _, next in
            next.map { $0 ? .success : .warning }
        }
        .onChange(of: refused) { _, next in
            if let next, next != released {
                released = next
                decided = nil
            }
        }
    }

    private func decision(allow: Bool) -> some View {
        let chosen = decided == allow
        return Button {
            decided = allow
            onDecide(allow)
        } label: {
            ActionLabel(title: chosen ? (allow ? "Allowing…" : "Denying…") : (allow ? "Allow Once" : "Deny"), busy: chosen, prominent: allow)
        }
        .buttonStyle(.press)
        .disabled(decided != nil)
        .opacity(decided != nil && !chosen ? 0.45 : 1)
        .animation(.touch, value: decided)
    }
}

extension View {
    /// The band a strip above a conversation sits on.
    func strip() -> some View { modifier(StripGround()) }
}

private struct StripGround: ViewModifier {
    @Environment(\.palette) private var palette

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: Radius.bubble, style: .continuous)
        content
            .padding(.horizontal, Space.m)
            .padding(.vertical, 10)
            .background(palette.surface, in: shape)
            .overlay(shape.strokeBorder(palette.lineSoft))
            .contentShape(Rectangle())
    }
}

private extension View {
    /// A menu behind the bar's title, drawn only while there is something for it to act on.
    @ViewBuilder func titleMenu<Subject, Items: View>(_ subject: Subject?, @ViewBuilder items: (Subject) -> Items) -> some View {
        if let subject {
            toolbarTitleMenu { items(subject) }
        } else {
            self
        }
    }
}
