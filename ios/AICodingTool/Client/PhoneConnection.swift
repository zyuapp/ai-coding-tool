import Foundation
import Network
import Observation
import UIKit

/// The line to one computer, and the one impure part: a socket, its timers, and what iOS does to an app
/// it suspends. Every decision comes from `MobileClient.reduce`; this only performs the effects and feeds
/// back what it hears.
@MainActor
@Observable
final class PhoneConnection {
    private(set) var state: MobileClientState
    /// What the computer brings to the thread list, set only when it moves, so a list is not drawn again for each word of a reply.
    private(set) var threads: ComputerThreads
    /// What the computer has to say to the user, set only when it changes.
    private(set) var notice: String?
    var live: Bool { state.connection == .live }
    var view: MobileView { state.view }
    /// The computer this connection dials. Nil only before the phone has ever dialled one.
    let origin: URL?
    /// The computer as this phone is paired with it, or nil until it is.
    private(set) var computer: PairedComputer?
    /// Hears that the computer took the phone in or its name changed, or, with nil, that it no longer knows the phone.
    @ObservationIgnored var onPairing: ((PhoneConnection, PairedComputer?) -> Void)?
    /// Whether a screen shows what the computer has open for this phone. Off screen, it is asked to let
    /// that go, or it would take the thread for one being read.
    @ObservationIgnored var onScreen = false {
        didSet { releaseUnseen() }
    }
    @ObservationIgnored private var released = false

    /// How long a line is given to come up, more each time it has not.
    static func connectTimeout(attempt: Int) -> Duration { .seconds(min(30, 10 * (attempt + 1))) }
    /// The computer pings every 15 seconds, so silence past this means the line is gone.
    static let staleAfter: Duration = .seconds(20)
    static let probeTimeout: Duration = .seconds(5)
    /// A line that has said nothing for this long is asked whether it still answers before it is given more to carry.
    static let quietAfter: Duration = .seconds(2)
    static let largeWrite = 64 * 1024
    /// How often a view that keeps moving is written down.
    static let keepEvery: Duration = .seconds(10)
    private static let disk = DispatchQueue(label: "com.zyuapp.aicodingtool.views", qos: .utility)
    static let offline = "Not connected to your computer."
    /// How long a line may be down before its computer is said to be out of reach, so one picked up again at once never flickers.
    static let awayAfter: Duration = .seconds(3)

    @ObservationIgnored private let storage: PhoneStorage
    private static let session = URLSession(configuration: .default)
    @ObservationIgnored private var socket: URLSessionWebSocketTask?
    @ObservationIgnored private var socketDelegate: SocketDelegate?
    @ObservationIgnored private var retry: Task<Void, Never>?
    @ObservationIgnored private var settle: Task<Void, Never>?
    @ObservationIgnored private var deadline: Task<Void, Never>?
    @ObservationIgnored private var reminder: Task<Void, Never>?
    @ObservationIgnored private var lastHeardAt = Date()
    @ObservationIgnored private var dialledAt = Date()
    /// How long this line took to come up, a few round trips: how much longer than usual its answers may take.
    @ObservationIgnored private var slack: Duration = .zero
    @ObservationIgnored private var keeping: Task<Void, Never>?
    @ObservationIgnored private var keptSession: String?
    /// Whether the line has been asked if it still answers, and has yet to say anything.
    @ObservationIgnored private var probing = false
    @ObservationIgnored private var recheck: Task<Void, Never>?
    /// Large writes the computer does not have yet. A ping sent behind one waits its turn, so its answer says nothing about the line.
    @ObservationIgnored private var uploads = 0
    @ObservationIgnored private var queue = UploadQueue()
    private var uploading: Bool { uploads > 0 || !queue.isEmpty }
    @ObservationIgnored private var reads: [String: CheckedContinuation<JSONValue, Error>] = [:]
    @ObservationIgnored private var readTimers: [String: (until: Date, timer: Task<Void, Never>)] = [:]
    /// What has arrived of the answers that come in parts.
    @ObservationIgnored private var parts: [String: String] = [:]
    @ObservationIgnored private var monitor: NWPathMonitor?
    @ObservationIgnored private var pathSatisfied = true
    @ObservationIgnored private var pathSignature: String?
    @ObservationIgnored private var foreground = true
    @ObservationIgnored private var storedVocabulary: MobileVocabulary?
    @ObservationIgnored private var leaving: Task<Void, Never>?
    @ObservationIgnored private var updatesChecked: Date?
    @ObservationIgnored private var usageRead: Date?

    /// The line to a paired computer, opening with what this phone last held of it.
    convenience init(computer: PairedComputer, storage: PhoneStorage) {
        var state = MobileClientState(credential: computer.credential, code: nil, deviceName: Self.deviceName, outbox: storage.readOutbox(for: computer.origin), vocabulary: storage.vocabulary(for: computer.origin))
        state.computerName = computer.name
        if let saved = storage.readView(for: computer.origin) { state.restore(saved) }
        self.init(origin: computer.origin, computer: computer, state: state, storage: storage)
    }

    /// The line to a computer being paired with, by the code its QR names.
    convenience init(pairing link: PairingLink, storage: PhoneStorage) {
        self.init(origin: link.origin, computer: nil, state: MobileClientState(credential: nil, code: link.code, deviceName: Self.deviceName, vocabulary: storage.vocabulary(for: link.origin)), storage: storage)
    }

    /// No line at all, standing in while the phone is paired with nothing. `origin` is the computer it last dialled.
    convenience init(unpaired origin: URL?, storage: PhoneStorage) {
        self.init(origin: origin, computer: nil, state: MobileClientState(credential: nil, code: nil, deviceName: Self.deviceName), storage: storage)
    }

    private init(origin: URL?, computer: PairedComputer?, state: MobileClientState, storage: PhoneStorage) {
        self.origin = origin
        self.computer = computer
        self.state = state
        self.storage = storage
        storedVocabulary = state.vocabulary
        threads = Self.threads(of: state, origin: origin, computer: computer, away: false)
        notice = Self.notice(of: state)
        guard state.entry != .blocked else { return }
        reminder = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(MobileClient.resendMs))
                guard let self else { return }
                // What a large write still holds up is not unanswered yet.
                if !self.uploading { self.dispatch(.remind) }
            }
        }
        watchNetwork()
        watchReach()
        open()
    }

    private static func threads(of state: MobileClientState, origin: URL?, computer: PairedComputer?, away: Bool) -> ComputerThreads {
        ComputerThreads(
            origin: origin ?? URL(string: "about:blank")!, name: state.computerName ?? computer?.title ?? "Computer",
            reach: state.connection == .live ? .live : away ? .away : .connecting, loaded: state.sessionId != nil,
            groups: state.view.groups, activity: state.view.activity, home: state.view.home, archived: state.view.archived, marksRead: state.view.settings != nil
        )
    }

    private static func notice(of state: MobileClientState) -> String? {
        state.notice ?? (state.view.error != state.dismissedError ? state.view.error : nil)
    }

    /// What the computer is called, on its own word or by its address.
    var name: String { threads.name }

    /// Whole milliseconds since 1970, as the computer's clock fields are counted.
    static var now: Double { (Date.now.timeIntervalSince1970 * 1000).rounded() }

    static var deviceName: String {
        UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
    }

    /// Hangs up for good. `forgetting` also has the computer stop sending this phone notices and lets go of what is kept of it.
    func close(forgetting: Bool = false) {
        if forgetting, state.connection == .live, state.takesPush, let socket {
            socket.send(.string(MobileClientMessage.pushToken(push: nil).text)) { _ in }
        }
        onPairing = nil
        drop()
        for task in [retry, settle, reminder, leaving, keeping] { task?.cancel() }
        keeping = nil
        monitor?.cancel()
        if forgetting, let origin { forgetView(of: origin) }
    }

    /// Answers with the id the computer acknowledges the command by. `words` ride with an edit until the
    /// computer answers it, and `draft` with a new thread's send in case the computer turns it down.
    @discardableResult
    func send(_ command: PhoneCommand, words: String? = nil, draft: String? = nil) -> String {
        let requestId = UUID().uuidString.lowercased()
        checkLine()
        dispatch(.dispatch(requestId: requestId, command: command, at: Self.now, words: words, draft: draft))
        return requestId
    }

    /// Where this phone now takes notices, or nil once it may not; the computer is told.
    func setPush(_ push: PhonePush?) {
        dispatch(.pushChanged(push))
    }

    func dismissNotice() {
        dispatch(.dismissNotice)
    }

    /// Older messages of a thread, kept above its live window while they still meet it.
    func keepEarlier(_ taskId: String, _ page: MobileThreadHistory) {
        dispatch(.earlierRead(taskId: taskId, page))
    }

    /// One read, answered by the computer or refused. A read is never held for a line that is down.
    func query(_ query: MobileQuery) async throws -> JSONValue {
        guard state.connection == .live, let socket else { throw QueryError(message: Self.offline) }
        checkLine()
        let requestId = UUID().uuidString.lowercased()
        return try await withCheckedThrowingContinuation { continuation in
            reads[requestId] = continuation
            write(.query(requestId: requestId, query: query), to: socket) { [weak self] arrived in
                guard let self else { return }
                if arrived { self.expect(requestId, for: query.timeout) } else { self.finishRead(requestId, .failure(QueryError(message: Self.offline))) }
            }
        }
    }

    /// Gives up on a read once the computer has had it this long, or its last part came this long ago, on a line as quick as most.
    private func expect(_ requestId: String, for patience: Duration) {
        guard reads[requestId] != nil else { return }
        let patience = patience + slack * 3
        let until = Date().addingTimeInterval(patience.seconds)
        if let set = readTimers[requestId] {
            guard until > set.until else { return }
            set.timer.cancel()
        }
        let timer = Task { [weak self] in
            try? await Task.sleep(for: patience)
            guard !Task.isCancelled else { return }
            self?.finishRead(requestId, .failure(QueryError(message: "Your computer did not answer in time.")))
        }
        readTimers[requestId] = (until, timer)
    }

    struct QueryError: LocalizedError {
        var message: String
        var errorDescription: String? { message }
    }

    /// The app came back to the foreground. A line silent too long is redialled now; one that looks
    /// fine is asked whether it still carries anything, and cut if it does not answer soon.
    func becameActive() {
        foreground = true
        let stale = socket != nil && (socket?.state != .running || Date().timeIntervalSince(lastHeardAt) > Self.staleAfter.seconds)
        dispatch(.wake(stale: stale))
        probe()
    }

    func resignedActive() {
        foreground = false
        keep()
    }

    private func dispatch(_ event: MobileClientEvent) {
        let (next, effects) = MobileClient.reduce(state, event)
        let moved = next.view != state.view || next.sessionId != state.sessionId
        if next.sessionId != state.sessionId { queue.forget() }
        if next != state { state = next }
        for effect in effects { perform(effect) }
        rememberComputer()
        watchReach()
        publish()
        releaseUnseen()
        if moved { keepSoon() }
    }

    private func publish() {
        let next = Self.threads(of: state, origin: origin, computer: computer, away: threads.reach == .away)
        if next != threads { threads = next }
        let said = Self.notice(of: state)
        if said != notice { notice = said }
    }

    /// Says the computer is out of reach once its line has been down a while.
    private func watchReach() {
        if live {
            leaving?.cancel()
            leaving = nil
        } else if leaving == nil {
            leaving = Task { [weak self] in
                try? await Task.sleep(for: Self.awayAfter)
                guard !Task.isCancelled, let self, !self.live else { return }
                self.threads.reach = .away
            }
        }
    }

    private func releaseUnseen() {
        guard state.view.thread != nil else { return released = false }
        guard !onScreen, live, !released else { return }
        released = true
        send(.newThread(projectId: nil, worktreeId: nil))
    }

    // MARK: Upkeep

    /// Whether the line dropped because the computer is restarting into the update it was installing.
    var restarting: Bool { !live && view.installingUpdate }

    /// Has the computer look for a newer app and engines now, at most once a minute.
    func checkForUpdates() {
        guard live, view.upkeep != nil else { return }
        if let updatesChecked, Date().timeIntervalSince(updatesChecked) < 60 { return }
        updatesChecked = Date()
        send(.checkForUpdates)
        send(.rereadEngines)
    }

    /// Has the computer read its plan limits again, unless this phone asked it within `gap` seconds.
    /// Each read starts a session with every provider, so only a pull asks with no gap.
    func readUsage(within gap: TimeInterval) {
        guard live, view.usage != nil else { return }
        if let usageRead, Date().timeIntervalSince(usageRead) < gap { return }
        usageRead = Date()
        send(.readUsage)
    }

    private func keepSoon() {
        guard keeping == nil else { return }
        let first = keptSession != state.sessionId
        keeping = Task { [weak self] in
            try? await Task.sleep(for: first ? .seconds(1) : Self.keepEvery)
            guard !Task.isCancelled else { return }
            self?.keep()
        }
    }

    /// Writes the view down for the next launch if it has moved since it last was, then tells the
    /// computer, which holds this phone's place at it for as long as it runs.
    private func keep() {
        guard keeping != nil else { return }
        keeping?.cancel()
        keeping = nil
        guard let saved = state.saved, let origin else { return }
        keptSession = saved.sessionId
        let storage = storage
        Self.disk.async { [weak self] in
            guard storage.writeView(saved, for: origin) else { return }
            Task { @MainActor [weak self] in
                guard let self, self.state.sessionId == saved.sessionId, self.state.connection == .live, let socket = self.socket else { return }
                self.write(.saved(sequence: saved.sequence), to: socket)
            }
        }
    }

    private func forgetView(of origin: URL) {
        let storage = storage
        Self.disk.async { storage.forgetView(for: origin) }
    }

    private func perform(_ effect: MobileClientEffect) {
        switch effect {
        case .send(let message):
            guard let socket, socket.state == .running else { return }
            write(message, to: socket)
        case .store(let credential):
            guard let origin else { break }
            computer = credential.map { PairedComputer(origin: origin, credential: $0, name: state.computerName) }
            onPairing?(self, computer)
        case .keep(let outbox):
            storage.writeOutbox(outbox, for: origin)
        case .disconnect:
            drop()
        case .connect(let delayMs):
            retry?.cancel()
            retry = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(delayMs))
                guard !Task.isCancelled else { return }
                self?.open()
            }
        case .settle(let delayMs):
            settle?.cancel()
            settle = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(delayMs))
                guard !Task.isCancelled else { return }
                self?.dispatch(.settled)
            }
        }
    }

    /// Keeps what the computer last said about itself: its vocabulary and its name.
    private func rememberComputer() {
        if state.vocabulary != storedVocabulary {
            storedVocabulary = state.vocabulary
            storage.writeVocabulary(state.vocabulary, for: origin)
        }
        if let name = state.computerName, let known = computer, known.name != name {
            computer?.name = name
            onPairing?(self, computer)
        }
    }

    private func disarm() {
        deadline?.cancel()
        deadline = nil
    }

    private func arm(_ delay: Duration) {
        disarm()
        deadline = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled, let self else { return }
            let dead = self.socket
            self.drop()
            if dead != nil { self.dispatch(.closed) }
        }
    }

    private func watch() {
        lastHeardAt = Date()
        probing = false
        arm(Self.staleAfter)
    }

    /// Closes the line without asking for another: a deliberate hang-up is not a dropped call.
    private func drop() {
        let closing = socket
        socketDelegate?.owner = nil
        lineLost()
        closing?.cancel(with: .normalClosure, reason: nil)
    }

    private func lineLost() {
        disarm()
        recheck?.cancel()
        recheck = nil
        probing = false
        socket = nil
        socketDelegate = nil
        uploads = 0
        for done in queue.lineLost() { done(false) }
        refuseReads()
    }

    private func open() {
        guard socket == nil, let origin, let url = socketURL(origin: origin) else { return }
        let delegate = SocketDelegate(owner: self)
        let task = Self.session.webSocketTask(with: url)
        task.delegate = delegate
        task.maximumMessageSize = 64 * 1024 * 1024
        socketDelegate = delegate
        socket = task
        dialledAt = Date()
        arm(Self.connectTimeout(attempt: state.attempt))
        task.resume()
        receive(on: task)
    }

    fileprivate func socketOpened(_ task: URLSessionWebSocketTask) {
        guard task === socket else { return }
        slack = .seconds(Date().timeIntervalSince(dialledAt))
        watch()
        dispatch(.opened(at: Self.now))
        rememberComputer()
    }

    fileprivate func socketClosed(_ task: URLSessionWebSocketTask) {
        guard task === socket else { return }
        lineLost()
        dispatch(.closed)
    }

    private func receive(on task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            Task { @MainActor [weak self] in
                guard let self, task === self.socket else { return }
                switch result {
                case .failure:
                    self.socketClosed(task)
                case .success(let message):
                    self.watch()
                    if case .string(let text) = message { self.heard(text) }
                    if task === self.socket { self.receive(on: task) }
                }
            }
        }
    }

    private func heard(_ text: String) {
        let (message, sequence) = parseServerFrame(text)
        guard let message else {
            if let sequence { dispatch(.skipped(sequence: sequence)) }
            return
        }
        if case .answer(_, let requestId, let result) = message {
            finishRead(requestId, result.mapError { QueryError(message: $0.message) as Error })
        }
        if case .part(_, let requestId, let text, let last) = message { take(text, of: requestId, last: last) }
        if case .ack(_, let requestId, _, _) = message { queue.settled(requestId) }
        dispatch(.received(message))
    }

    /// Answers come one after another, so a part of any of them says the others are still on their way.
    private func take(_ text: String, of requestId: String, last: Bool) {
        for waiting in readTimers.keys { expect(waiting, for: Self.staleAfter) }
        guard reads[requestId] != nil else { return }
        parts[requestId, default: ""] += text
        guard last else { return }
        let whole = Data(parts[requestId, default: ""].utf8)
        finishRead(requestId, Result { try JSONDecoder().decode(JSONValue.self, from: whole) })
    }

    private func finishRead(_ requestId: String, _ result: Result<JSONValue, Error>) {
        parts[requestId] = nil
        readTimers.removeValue(forKey: requestId)?.timer.cancel()
        reads.removeValue(forKey: requestId)?.resume(with: result)
    }

    private func refuseReads() {
        for requestId in Array(reads.keys) { finishRead(requestId, .failure(QueryError(message: Self.offline))) }
    }

    private func probe() {
        guard let socket, socket.state == .running, state.connection == .live, !probing, !uploading else { return }
        probing = true
        socket.send(.string(MobileClientMessage.ping(at: Self.now).text)) { _ in }
        arm(max(Self.probeTimeout, slack * 3))
    }

    /// Something is about to be asked of the line. One gone quiet is asked first whether it still
    /// answers, so what the user just did is not left on a dead line until the line's own silence gives it away.
    /// A line heard from just now is asked only if it then says nothing to what it is about to be given.
    private func checkLine() {
        recheck?.cancel()
        recheck = nil
        guard !uploading else { return }
        guard Date().timeIntervalSince(lastHeardAt) <= Self.quietAfter.seconds else { return probe() }
        let asked = Date()
        recheck = Task { [weak self] in
            try? await Task.sleep(for: Self.quietAfter)
            guard !Task.isCancelled, let self, self.lastHeardAt < asked, !self.uploading else { return }
            self.probe()
        }
    }

    /// Writes to the line. `done` hears whether the write went, and for a large one waits until the
    /// computer has all of it, which its answer to a ping sent behind it says. A computer that takes a
    /// large one in parts is sent it so.
    private func write(_ message: MobileClientMessage, to socket: URLSessionWebSocketTask, done: (@MainActor (Bool) -> Void)? = nil) {
        if state.lean, queue.take(message, done: done) { return sendPart(to: socket) }
        let text = message.text
        let large = text.utf8.count > Self.largeWrite
        if large { uploads += 1 }
        let finish: @Sendable (Error?) -> Void = { [weak self] error in
            Task { @MainActor [weak self] in
                if large, let self, self.socket === socket, self.uploads > 0 { self.uploads -= 1 }
                done?(error == nil)
            }
        }
        socket.send(.string(text)) { error in
            guard large, error == nil else { return finish(error) }
            socket.sendPing(pongReceiveHandler: finish)
        }
    }

    private func sendPart(to socket: URLSessionWebSocketTask) {
        guard let part = queue.next() else { return }
        let sentAt = Date()
        let finish: @Sendable (Error?) -> Void = { [weak self] error in
            Task { @MainActor [weak self] in
                guard let self, self.socket === socket, error == nil else { return }
                self.queue.arrived(after: Date().timeIntervalSince(sentAt))?(true)
                self.sendPart(to: socket)
            }
        }
        socket.send(.string(part)) { error in
            if let error { finish(error) } else { socket.sendPing(pongReceiveHandler: finish) }
        }
    }

    /// The network moved under the app: a socket that rode the old one is redialled now, and one with
    /// no network at all is down whatever it has yet to notice.
    private func watchNetwork() {
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let satisfied = path.status == .satisfied
            let signature = path.availableInterfaces.map(\.name).joined(separator: ",")
            Task { @MainActor [weak self] in self?.networkChanged(satisfied: satisfied, signature: signature) }
        }
        monitor.start(queue: DispatchQueue(label: "com.zyuapp.aicodingtool.network"))
        self.monitor = monitor
    }

    private func networkChanged(satisfied: Bool, signature: String) {
        let first = pathSignature == nil
        let moved = !pathSatisfied || (pathSignature != nil && pathSignature != signature)
        pathSatisfied = satisfied
        pathSignature = signature
        if !satisfied {
            guard socket != nil else { return }
            drop()
            dispatch(.closed)
            return
        }
        guard foreground, !first, moved else { return }
        dispatch(.wake(stale: socket != nil))
    }
}

private final class SocketDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    weak var owner: PhoneConnection?

    init(owner: PhoneConnection) {
        self.owner = owner
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        Task { @MainActor [weak self] in self?.owner?.socketOpened(webSocketTask) }
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        Task { @MainActor [weak self] in self?.owner?.socketClosed(webSocketTask) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let socket = task as? URLSessionWebSocketTask else { return }
        Task { @MainActor [weak self] in self?.owner?.socketClosed(socket) }
    }
}

private extension Duration {
    var seconds: Double {
        let (seconds, attoseconds) = components
        return Double(seconds) + Double(attoseconds) / 1e18
    }
}
