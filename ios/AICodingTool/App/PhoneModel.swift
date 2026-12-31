import Foundation
import Observation

/// Where the phone is past the thread list: the thread it has open, or one of that thread's panels.
enum Route: Hashable {
    case thread
    case changes
    case terminal
    case browser
    case simulator
    case archived

    var panel: Bool { self != .thread && self != .archived }
}

/// A thread the phone has asked the computer to open: what to show meanwhile, what it waits for, and the commands that asked.
struct Opening: Equatable {
    var title: String
    var project: String?
    /// The thread id asked for, or "draft" for a new thread.
    var want: String
    /// What this phone had open when it asked.
    var was: String
    var commands: [PhoneCommand]
    /// The ids the commands were sent under, by which the computer turns one down.
    var requests: [String] = []
}

/// The phone's screens and what they ask of its computers. The list holds every computer's threads; the
/// thread or draft past it is on one of them, whose `connection` everything there speaks to. A computer keeps
/// this phone's open thread apart from its own window's, so the phone asks for a thread and shows it once it arrives.
@MainActor
@Observable
final class PhoneModel {
    let computers: PairedComputers
    /// The computer whose thread or draft is open.
    var connection: PhoneConnection { computers.active }
    @ObservationIgnored let pictures = PictureStore()
    var path: [Route] = []
    private(set) var opening: Opening?
    private(set) var missed: Opening?
    /// Why the computer turned the last opening down.
    private(set) var missedReason: String?
    /// What the thread screen is on, kept so a computer that forgot it is asked for it again, once.
    @ObservationIgnored private var showing: String?
    @ObservationIgnored private var reasked: String?
    var activityProject: String? {
        didSet { storage.activityProject = activityProject }
    }
    /// The computers the list is narrowed to, by origin, or none for every one.
    var pickedComputers: Set<String> {
        didSet { storage.pickedComputers = pickedComputers }
    }
    var folded: Set<String> {
        didSet { storage.folded = folded }
    }
    /// Unsent words by thread, kept for as long as the app runs.
    @ObservationIgnored private var drafts: [String: String] = [:]
    /// Pictures and files picked for the next message, by thread.
    var pickedImages: [String: [PickedImage]] = [:]
    var pickedFiles: [String: [PickedFile]] = [:]
    /// Passages quoted for the next message, by thread.
    private(set) var quotes: [String: [Annotation]] = [:]
    /// What each thread's review is on.
    private(set) var reviews: [String: Review] = [:]
    /// The commits each thread's messages name that its checkout holds.
    private(set) var commits: [String: Set<String>] = [:]
    @ObservationIgnored private var commitsAsked: [String: Set<String>] = [:]
    /// The refills and refusals already taken, by the request each answered.
    @ObservationIgnored private var taken: Set<String> = []
    /// The draft last filled from outside its composer, so a composer showing it reads it again, and
    /// takes the keyboard when the words are ones to rewrite.
    private(set) var refilled: (id: UUID, key: String, focus: Bool)?

    @ObservationIgnored private let storage: PhoneStorage
    /// The thread whose panel is on screen.
    @ObservationIgnored private var panelOf: String?
    /// Each "/" menu read, by computer, checkout and engine: empty when the computer had none to give.
    private(set) var commandLists: [String: [SlashCommand]] = [:]
    @ObservationIgnored private var commandsRead: [String: Date] = [:]

    init(computers: PairedComputers, storage: PhoneStorage = PhoneStorage()) {
        self.computers = computers
        self.storage = storage
        activityProject = storage.activityProject
        pickedComputers = storage.pickedComputers
        folded = storage.folded
        computers.onActiveReplaced = { [weak self] in self?.leaveForList() }
    }

    var state: MobileClientState { connection.state }
    var view: MobileView { connection.state.view }
    var live: Bool { connection.live }
    /// Commands only wait on the line while it is down; on a live one they are simply on their way.
    var waiting: Int { live ? 0 : state.outbox.count }
    var catalog: EngineCatalog { EngineCatalog(vocabulary: state.vocabulary, engines: view.engines) }
    /// The computer the notice on show is from: the one on screen before any other.
    private var noticed: PhoneConnection? { ([connection] + computers.lines).first { $0.notice != nil } }
    /// What a computer has to say, by name where it could be any of several.
    var notice: String? {
        if let lost = computers.lost { return lost }
        guard let noticed, let notice = noticed.notice else { return nil }
        return computers.several && (path.isEmpty || noticed !== connection) ? "\(noticed.name): \(notice)" : notice
    }

    func dismissNotice() {
        if computers.lost != nil { computers.dismissLost() } else { noticed?.dismissNotice() }
    }

    /// Whether holding Send can listen: the computer has its speech model and the line is up.
    var canDictate: Bool { live && view.dictation == true }

    /// What the computer shows this phone: a thread's id, "draft", or "none".
    var current: String {
        if let thread = view.thread { return thread.id }
        return view.draft != nil ? "draft" : "none"
    }

    /// Whether the phone is still waiting for the thread it asked for.
    var pending: Bool {
        guard let opening else { return false }
        return current == opening.was && current != opening.want
    }

    /// The thread on its way as this phone last had it, to read and write to until it arrives. What may
    /// have been answered or ended since is left out.
    var recalled: MobileThreadView? {
        guard pending, let want = opening?.want, var thread = state.shelf.first(where: { $0.id == want }) else { return nil }
        thread.approval = nil
        thread.question = nil
        thread.decisions = nil
        thread.suggestions = nil
        thread.requests = nil
        thread.site = nil
        thread.memoryStop = nil
        thread.limit = nil
        thread.offers = nil
        thread.activity = nil
        thread.goal = nil
        thread.members = nil
        thread.coordination = nil
        thread.place = nil
        thread.background = nil
        thread.dock = nil
        thread.queued = []
        if let home = view.home, home.id == want { thread.status = home.working ? "running" : "idle" }
        if let row = view.groups.lazy.flatMap(\.threads).first(where: { $0.id == want }) { thread.status = row.status }
        return thread
    }

    @discardableResult
    func send(_ command: PhoneCommand) -> String {
        connection.send(command)
    }

    /// Asks something of the computer a listed row is on, whichever is on screen.
    func send(_ command: PhoneCommand, to origin: URL) {
        computers.line(origin)?.send(command)
    }

    /// Tells the computer a recording has begun, so its speech model is loaded by the time the words arrive.
    func prepareDictation() {
        Task { _ = try? await connection.query(.listening) }
    }

    /// The computer's words for a held recording. A line that drops under it is waited for, and the
    /// recording sent again, for as long as a minute.
    func transcribe(_ wav: Data) async throws -> String {
        struct Heard: Decodable { var text: String }
        let audio = ((state.lean ? PackedSpeech.pack(wav) : nil) ?? wav).base64EncodedString()
        let patience = Date().addingTimeInterval(60)
        let connection = connection
        while true {
            do {
                return try await connection.query(.transcribe(audio: audio)).decode(Heard.self).text
            } catch let error as PhoneConnection.QueryError where error.message == PhoneConnection.offline {
                repeat { try await Task.sleep(for: .milliseconds(200)) } while !connection.live && Date() < patience
                guard connection.live, Date() < patience else { throw error }
            }
        }
    }

    // MARK: Opening threads

    func isHome(_ taskId: String?) -> Bool { taskId != nil && taskId == view.home?.id }

    func openHome() {
        guard let line = computers.home, let home = line.threads.home else { return }
        openThread(home.id, title: MobileHome.title, project: nil, on: line)
    }

    /// The computer to open a thread on: the one on screen if it lists or leads it, else any that lists it.
    private func holder(of taskId: String) -> PhoneConnection {
        if connection.threads.holds(taskId) || view.thread?.members?.contains(where: { $0.id == taskId }) == true { return connection }
        return computers.lines.first { $0.threads.holds(taskId) } ?? connection
    }

    func openThread(_ taskId: String, title: String, project: String?, on line: PhoneConnection? = nil) {
        computers.activate(line ?? holder(of: taskId))
        request(Opening(title: title, project: project, want: taskId, was: current, commands: [.select(taskId)]))
    }

    /// Starts a draft on a computer, the one on screen unless another is named. What was typed into the draft stays.
    func newThread(projectId: String?, project: String?, worktreeId: String? = nil, on line: PhoneConnection? = nil) {
        if let line { computers.activate(line) }
        request(Opening(title: "New thread", project: project, want: "draft", was: current, commands: [.newThread(projectId: projectId, worktreeId: worktreeId)]))
    }

    /// Where a thread started from the list begins.
    var start: (line: PhoneConnection, project: MobileProjectGroup?)? {
        guard let start = ThreadList.start(computers.threads, picked: pickedComputers, chosen: activityProject), let line = computers.line(start.origin) else { return nil }
        return (line, start.project)
    }

    func startFromList() {
        let start = start
        newThread(projectId: start?.project?.projectId, project: start?.project?.name, on: start?.line)
    }

    func recentProjects(on line: PhoneConnection) -> [String] { line.origin.map(storage.recentProjects) ?? [] }

    /// Points the draft at what was picked in its project picker.
    func pick(_ project: MobileProjectGroup?, on line: PhoneConnection) {
        if let projectId = project?.projectId, let origin = line.origin { storage.rememberProject(projectId, on: origin) }
        guard line !== connection || project?.projectId != view.draft?.projectId else { return }
        newThread(projectId: project?.projectId, project: project?.name, on: line)
    }

    /// Adds a folder as a project on a computer and points the draft at it.
    func startIn(folder: String, on line: PhoneConnection) {
        computers.activate(line)
        request(Opening(title: "New thread", project: folder.split(separator: "/").last.map(String.init), want: "draft", was: current, commands: [.addProject(folder)]))
    }

    func retryMissed() {
        guard let missed else { return }
        request(Opening(title: missed.title, project: missed.project, want: missed.want, was: current, commands: missed.commands))
    }

    private func request(_ ask: Opening) {
        var ask = ask
        missed = nil
        missedReason = nil
        showing = ask.want
        reasked = nil
        if path != [.thread] { path = [.thread] }
        ask.requests = ask.commands.map { send($0) }
        opening = ask
        reconsiderOpening()
    }

    /// Lets go of an opening once what it asked for has arrived, or the computer took the ask and
    /// shows what it did before: a thread that opens inside the one on screen. It waits for as long
    /// as the line takes, and is missed only once its commands are let go of unanswered.
    func reconsiderOpening() {
        if let missed, current == missed.want { self.missed = nil }
        guard let opening else { return keepShowing() }
        let owed = opening.requests.contains { id in state.outbox.contains { $0.requestId == id } }
        let landed = !owed && opening.want != "draft" && opening.requests.last == state.answered
        if current != opening.was || current == opening.want || landed {
            self.opening = nil
            showing = current
            return
        }
        guard !owed else { return }
        self.opening = nil
        missed = opening
        missedReason = state.returned.flatMap { opening.requests.contains($0.requestId) ? $0.message : nil }
    }

    /// A thread this phone started or forked takes the screen. A computer that restarted shows its
    /// draft again, and is asked once for the thread the screen was on.
    private func keepShowing() {
        guard path.first == .thread, missed == nil, let showing else { return }
        if current == showing {
            reasked = nil
            return
        }
        if view.thread != nil {
            self.showing = current
            return
        }
        guard showing != "draft", showing != "none", reasked != showing, live else { return }
        reasked = showing
        send(.select(showing))
    }

    func back() {
        leaveThread()
        if !path.isEmpty { path.removeLast() }
    }

    /// Called when the navigation stack pops on its own, such as by the edge swipe.
    func pathChanged() {
        if path.isEmpty { leaveThread() }
    }

    /// Back to the list, with nothing asked for or open.
    private func leaveForList() {
        leaveThread()
        path = []
    }

    private func leaveThread() {
        opening = nil
        missed = nil
        missedReason = nil
        showing = nil
        reasked = nil
    }

    func enter(_ panel: Route) {
        panelOf = view.thread?.id
        if panel == .changes, let panelOf, case .commit = reviews[panelOf]?.range { reviews[panelOf]?.range = .uncommitted }
        if path.last != panel { path.append(panel) }
    }

    /// A panel belongs to one thread; when the computer moves on, so does the phone.
    func threadMoved() {
        if path.last?.panel == true, view.thread?.id != panelOf { path.removeLast() }
    }

    // MARK: Review

    func review(_ taskId: String, _ change: (inout Review) -> Void) {
        var review = reviews[taskId] ?? Review()
        change(&review)
        reviews[taskId] = review
    }

    /// Opens the review on one commit.
    func enter(commit: String) {
        guard let thread = view.thread, thread.reviewable else { return }
        enter(.changes)
        review(thread.id) { $0.range = .commit(commit: commit) }
    }

    /// Asks which hashes a thread's messages name are commits, each once.
    func findCommits(_ taskId: String, in messages: [MobileMessage]) async {
        guard live, state.panels else { return }
        let named = messages.flatMap { $0.kind == "assistant" ? CommitHash.named(in: $0.text) : [] }
        let fresh = Set(named).subtracting(commitsAsked[taskId] ?? [])
        guard !fresh.isEmpty else { return }
        let asked = Array(fresh.prefix(CommitHash.most))
        guard let held = try? await connection.query(.commits(taskId: taskId, hashes: asked)).decode([String].self) else { return }
        commitsAsked[taskId, default: []].formUnion(asked)
        if !held.isEmpty { commits[taskId, default: []].formUnion(held) }
    }

    // MARK: Side chats

    /// Forks a conversation beside the open thread and opens it.
    func startSideChat() {
        guard let thread = view.thread else { return }
        let chatId = UUID().uuidString.lowercased()
        request(Opening(title: "Side chat", project: thread.projectName, want: chatId, was: current, commands: [.sideChatOpen(taskId: thread.id, chatId: chatId), .select(chatId)]))
    }

    /// Ends the side chat on screen, which goes for good, and returns to the thread it was forked beside.
    func closeSideChat() {
        guard let chat = view.thread, let source = chat.beside else { return }
        openThread(source.id, title: source.title, project: chat.projectName)
        send(.sideChatClose(chatId: chat.id))
    }

    // MARK: Pull requests

    /// What GitHub last said of each thread's branch, asked while the thread is open.
    private var pullRequests: [String: PullRequestAnswer] = [:]
    @ObservationIgnored private var pullRequestsRead: [String: Date] = [:]

    /// The pull request a thread's work is on: GitHub's own answer, else the one the computer remembers.
    func pullRequest(_ thread: MobileThreadView) -> PullRequestLink? {
        if case .found(let found) = pullRequests[thread.id] {
            return PullRequestLink(checks: found.checks, review: found.review, conflicts: found.conflicts, number: found.number, url: found.url, state: found.state, title: found.title)
        }
        return thread.pullRequest
    }

    func readPullRequest(within gap: TimeInterval) {
        guard live, let thread = view.thread, thread.offers != nil, thread.reviewable else { return }
        if let read = pullRequestsRead[thread.id], Date().timeIntervalSince(read) < gap { return }
        pullRequestsRead[thread.id] = Date()
        Task { [connection] in
            guard let answer = try? await connection.query(.pullRequest(taskId: thread.id)).decode(PullRequestAnswer.self) else {
                pullRequestsRead[thread.id] = nil
                return
            }
            pullRequests[thread.id] = answer
        }
    }

    // MARK: Actions

    /// Archives the open thread and leaves it.
    func archiveOpen(_ taskId: String) {
        back()
        send(.archive(taskId))
    }

    /// Dismisses what a list shows on each computer it shows it from.
    func dismissAll(_ rows: [ListedThread], projectId: String?) {
        for origin in Set(rows.map(\.origin)) { send(.dismissAll(projectId: projectId), to: origin) }
    }

    /// Marks every thread read on the computers the list shows.
    func readAll() {
        for computer in ThreadList.shown(computers.threads, picked: pickedComputers) where computer.unread { send(.taskReadAll(localOnly: true), to: computer.origin) }
    }

    func toggleFolded(_ key: String) {
        if folded.contains(key) { folded.remove(key) } else { folded.insert(key) }
    }

    // MARK: Composer

    func draft(for key: String) -> String { drafts[key] ?? "" }

    func keepDraft(_ text: String, for key: String) {
        drafts[key] = text.isEmpty ? nil : text
    }

    /// Where a "/" menu is read from: the thread, or the draft when `taskId` is nil, and the checkout and
    /// engine it runs in, which is what the list is kept by.
    struct CommandScope: Equatable {
        var taskId: String?
        var checkout: String
        var engine: String
    }

    private func commandsKey(_ scope: CommandScope) -> String {
        "\(connection.origin?.absoluteString ?? "")|\(scope.checkout)|\(scope.engine)"
    }

    /// The list last read for the scope, or nil before its first read has answered.
    func commands(for scope: CommandScope) -> [SlashCommand]? { commandLists[commandsKey(scope)] }

    /// Reads the scope's list again at most once a minute, keeping the last one meanwhile, so skills
    /// installed since show up without typing waiting on the computer. A read nobody answered, such as
    /// one cut off by the line dropping, is tried again the next time the menu opens or the line returns.
    func readCommands(for scope: CommandScope) {
        guard live else { return }
        let key = commandsKey(scope)
        if let read = commandsRead[key], Date().timeIntervalSince(read) < 60 { return }
        let started = Date()
        commandsRead[key] = started
        Task { [connection] in
            do {
                let answer = try await connection.query(.commands(taskId: scope.taskId)).decode(CommandDiscovery.self)
                commandLists[key] = answer.commands ?? commandLists[key] ?? []
            } catch {
                if commandsRead[key] == started { commandsRead[key] = nil }
                commandLists[key] = commandLists[key] ?? []
            }
        }
    }

    /// The thread whose older messages are being read, so a second tap waits for the first.
    private(set) var readingEarlier: String?
    /// Why the last read of a thread's older messages failed, shown until the next try.
    private(set) var earlierFailed: (taskId: String, message: String)?

    /// The open thread's messages with any older ones read above them, and how many are still on the computer.
    func transcript(_ thread: MobileThreadView) -> (messages: [MobileMessage], omitted: Int) {
        guard let earlier = state.earlier, earlier.taskId == thread.id, earlier.end == thread.omitted else { return (thread.messages, thread.omitted) }
        return (earlier.messages + thread.messages, earlier.start)
    }

    /// Reads the page of messages just above what the thread shows. A page the live window slid past
    /// while it was read no longer meets it, and is asked for again from where the window now starts.
    func readEarlier(_ taskId: String) {
        guard readingEarlier == nil else { return }
        readingEarlier = taskId
        earlierFailed = nil
        Task { [connection] in
            defer { readingEarlier = nil }
            do {
                for _ in 0..<3 {
                    guard let thread = view.thread, thread.id == taskId, transcript(thread).omitted > 0 else { return }
                    let page = try await connection.query(.history(taskId: taskId, before: transcript(thread).omitted)).decode(MobileThreadHistory.self)
                    guard let now = view.thread, now.id == taskId else { return }
                    if page.end == transcript(now).omitted { return connection.keepEarlier(taskId, page) }
                }
                earlierFailed = (taskId, "The thread moved while reading. Try again.")
            } catch {
                earlierFailed = (taskId, error.localizedDescription)
            }
        }
    }

    /// Adds a passage to the next message, or puts it in place of the one it was made from.
    func quote(_ passage: Annotation, in key: String) {
        if let index = quotes[key]?.firstIndex(where: { $0.id == passage.id }) { quotes[key]?[index] = passage } else { quotes[key, default: []].append(passage) }
    }
    func unquote(_ id: String, in key: String) { quotes[key]?.removeAll { $0.id == id } }

    /// Starts a new thread from this phone's draft with one command, which carries its words and what goes with them.
    func sendDraft(_ text: String, _ enclosed: Enclosed) {
        send(.message(nil, text: text, enclosed))
    }

    /// The words of a new thread this phone sent that the computer has yet to answer.
    var startingWords: String? {
        state.outbox.last { $0.command.taskId == nil && ($0.command.kind == .taskSend || $0.command.kind == .attachmentsSend) }?.command.text
    }

    /// Words the computer turned down go back to the draft they left, whichever screen is showing,
    /// unless something has been typed there since.
    func takeReturned() {
        for line in computers.lines { takeReturned(from: line) }
    }

    private func takeReturned(from line: PhoneConnection) {
        guard let returned = line.state.returned, taken.insert(returned.requestId).inserted else { return }
        if line === connection { reconsiderOpening() }
        let command = returned.command
        let words: String? = switch command.kind {
        case .viewSetPrompt: command.taskId == nil ? command.json["prompt"]?.stringValue : nil
        case .taskSend: command.text ?? returned.draft
        case .attachmentsSend: command.text
        default: nil
        }
        let key = command.taskId ?? "draft"
        if command.kind == .attachmentsSend { giveBack(Enclosed(returned: command.json), to: key) }
        guard let words, !words.isEmpty, draft(for: key).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        keepDraft(words, for: key)
        refilled = (UUID(), key, false)
    }

    /// What went with the words goes back beside them, unless something else has been added there since.
    private func giveBack(_ enclosed: Enclosed, to key: String) {
        guard pickedImages[key] == nil, pickedFiles[key] == nil, quotes[key]?.isEmpty != false else { return }
        let images = enclosed.pictures.compactMap(PickedImage.init(sent:))
        pickedImages[key] = images.isEmpty ? nil : images
        pickedFiles[key] = enclosed.files.isEmpty ? nil : enclosed.files.map { PickedFile(name: $0.name, data: $0.data) }
        quotes[key] = enclosed.quotes
    }

    /// Spoken words follow whatever that draft holds, whether or not its thread is still on screen.
    func addSpokenWords(_ words: String, to key: String) {
        let typed = draft(for: key).trimmingCharacters(in: .whitespacesAndNewlines)
        keepDraft(typed.isEmpty ? words : "\(typed) \(words)", for: key)
        refilled = (UUID(), key, false)
    }

    /// A queued message on its way out of the queue. The edit is kept with the outbox, so it outlives
    /// the app being closed and the phone talking to another computer meanwhile.
    var editing: (taskId: String, messageId: String)? {
        guard let entry = state.outbox.first(where: { $0.words != nil }), let taskId = entry.command.taskId, let messageId = entry.command.json["messageId"]?.stringValue else { return nil }
        return (taskId, messageId)
    }

    /// Asks for a queued message back; its words reach the composer only once it has left the queue.
    func editQueued(_ taskId: String, _ message: MobileQueuedMessage) {
        guard editing == nil else { return }
        connection.send(.editQueued(taskId, messageId: message.id), words: message.text)
    }

    /// Words of an edit the computer took join its thread's draft, whichever screen is showing.
    func takeRefills() {
        for line in computers.lines { takeRefill(from: line) }
    }

    private func takeRefill(from line: PhoneConnection) {
        guard let refill = line.state.refill, taken.insert(refill.requestId).inserted else { return }
        let typed = draft(for: refill.taskId).trimmingCharacters(in: .whitespacesAndNewlines)
        keepDraft(typed.isEmpty ? refill.words : "\(typed)\n\n\(refill.words)", for: refill.taskId)
        refilled = (UUID(), refill.taskId, true)
    }
}
