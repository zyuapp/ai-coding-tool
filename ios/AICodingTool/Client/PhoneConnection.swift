import Foundation
import Network
import Observation
import UIKit

/// The one impure part: a socket, its timers, and what iOS does to an app it suspends. Every
/// decision comes from `MobileClient.reduce`; this only performs the effects and feeds back what it hears.
@MainActor
@Observable
final class PhoneConnection {
    private(set) var state: MobileClientState
    var live: Bool { state.connection == .live }
    /// The computer this connection dials: one of `computers`, or one being paired.
    private(set) var origin: URL?
    /// Every computer this phone is paired with. The connection talks to one at a time.
    private(set) var computers: [PairedComputer]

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

    @ObservationIgnored private let storage: PhoneStorage
    @ObservationIgnored private let session = URLSession(configuration: .default)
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
    /// Where this phone takes notices, kept across computers since every one it is paired with is told.
    @ObservationIgnored private var push: PhonePush?

    init(storage: PhoneStorage = PhoneStorage()) {
        self.storage = storage
        let computers = storage.readComputers()
        self.computers = computers
        let current = computers.first { $0.origin == storage.origin } ?? computers.first
        let dialled = current?.origin ?? storage.origin
        origin = dialled
        let vocabulary = storage.vocabulary(for: dialled)
        storedVocabulary = vocabulary
        state = MobileClientState(credential: current?.credential, code: nil, deviceName: Self.deviceName, outbox: storage.readOutbox(for: dialled), vocabulary: vocabulary)
        state.computerName = current?.name
        if current != nil, let saved = storage.readView(for: dialled) { state.restore(saved) }
        reminder = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(MobileClient.resendMs))
                guard let self else { return }
                // What a large write still holds up is not unanswered yet.
                if !self.uploading { self.dispatch(.remind) }
            }
        }
        watchNetwork()
        if state.credential != nil { open() }
    }

    /// Whole milliseconds since 1970, as the computer's clock fields are counted.
    static var now: Double { (Date.now.timeIntervalSince1970 * 1000).rounded() }

    static var deviceName: String {
        UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
    }

    /// Pairs with the computer a QR code's link names, alongside any already paired.
    func pair(with link: PairingLink) {
        hangUp()
        origin = link.origin
        storage.origin = link.origin
        storedVocabulary = storage.vocabulary(for: link.origin)
        state = MobileClientState(credential: nil, code: link.code, deviceName: Self.deviceName, vocabulary: storedVocabulary)
        state.push = push
        storage.writeOutbox([], for: link.origin)
        storage.forgetView(for: link.origin)
        open()
    }

    /// Talks to another paired computer instead. What is still owed to the one left waits for the phone to come back to it.
    func switchTo(_ computer: PairedComputer) {
        guard computer.origin != origin || state.credential == nil else { return }
        keep()
        hangUp()
        origin = computer.origin
        storage.origin = computer.origin
        storedVocabulary = storage.vocabulary(for: computer.origin)
        state = MobileClientState(credential: computer.credential, code: nil, deviceName: Self.deviceName, outbox: storage.readOutbox(for: computer.origin), vocabulary: storedVocabulary)
        state.computerName = computer.name
        if let saved = storage.readView(for: computer.origin) { state.restore(saved) }
        dispatch(.pushChanged(push))
        open()
    }

    /// Unpairs from a computer on this phone. Its own list keeps the phone until it is revoked there.
    func forget(_ computer: PairedComputer) {
        if computer.origin == origin, state.connection == .live, state.takesPush, let socket {
            socket.send(.string(MobileClientMessage.pushToken(push: nil).text)) { _ in }
        }
        computers.removeAll { $0.origin == computer.origin }
        storage.writeComputers(computers)
        storage.writeOutbox([], for: computer.origin)
        forgetView(of: computer.origin)
        guard computer.origin == origin else { return }
        if let next = computers.first {
            switchTo(next)
        } else {
            hangUp()
            state = MobileClientState(credential: nil, code: nil, deviceName: Self.deviceName)
        }
    }

    private func hangUp() {
        drop()
        retry?.cancel()
        settle?.cancel()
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

    /// Where this phone now takes notices, or nil once it may not; the computer on the line is told.
    func setPush(_ push: PhonePush?) {
        self.push = push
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
        if moved { keepSoon() }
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
        if origin == self.origin {
            keeping?.cancel()
            keeping = nil
        }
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
            if let credential {
                remember(PairedComputer(origin: origin, credential: credential, name: state.computerName))
            } else {
                computers.removeAll { $0.origin == origin }
                storage.writeComputers(computers)
                forgetView(of: origin)
            }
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

    /// Adds or updates a paired computer, keeping the list in the order computers were paired.
    private func remember(_ computer: PairedComputer) {
        if let index = computers.firstIndex(where: { $0.origin == computer.origin }) {
            guard computers[index] != computer else { return }
            computers[index] = computer
        } else {
            computers.append(computer)
        }
        storage.writeComputers(computers)
    }

    /// Keeps what the computer last said about itself: its vocabulary and its name.
    private func rememberComputer() {
        if state.vocabulary != storedVocabulary {
            storedVocabulary = state.vocabulary
            storage.writeVocabulary(state.vocabulary, for: origin)
        }
        if let name = state.computerName, let origin, var computer = computers.first(where: { $0.origin == origin }), computer.name != name {
            computer.name = name
            remember(computer)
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
        let task = session.webSocketTask(with: url)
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
