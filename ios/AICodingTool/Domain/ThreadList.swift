import Foundation

/// How a paired computer's line stands, as lists and pickers say it.
enum ComputerReach: Equatable, Sendable {
    case live
    /// On its way, or down too briefly to say so.
    case connecting
    case away

    /// What to say beside its name, or nil while it can be used.
    var label: String? {
        switch self {
        case .live: nil
        case .connecting: "Connecting…"
        case .away: "Offline"
        }
    }
}

/// What one paired computer brings to the thread list. It moves only when the list does, never with a reply being written.
struct ComputerThreads: Equatable, Identifiable, Sendable {
    var origin: URL
    var name: String
    var reach: ComputerReach
    /// Whether its threads have been read, now or before.
    var loaded: Bool
    var groups: [MobileProjectGroup]
    var activity: MobileActivity
    var home: MobileHome?
    /// Nil on a computer that keeps no archive a phone can read.
    var archived: Int?
    /// Whether it takes Mark All as Read from a phone.
    var marksRead: Bool

    var id: URL { origin }
    var projects: [MobileProjectGroup] { groups.filter { $0.projectId != nil } }
    var unread: Bool { marksRead && groups.contains { $0.threads.contains(where: \.unread) } }

    func holds(_ taskId: String) -> Bool { home?.id == taskId || groups.contains { $0.threads.contains { $0.id == taskId } } }
}

/// A thread in the list, with the computer that holds it.
struct ListedThread: Equatable, Identifiable, Sendable {
    var thread: MobileThreadEntry
    var origin: URL
    /// The computer's name, while the phone is paired with more than one.
    var computer: String?
    /// Whether its computer is out of reach, so what it was doing is not known.
    var away = false

    var id: String { "\(origin.absoluteString)|\(thread.id)" }
}

/// A project the list can be narrowed to.
struct ListedProject: Equatable, Identifiable, Sendable {
    var id: String
    var name: String
    var origin: URL
    var computer: String?
}

/// Every computer's threads ranked together, narrowed to some computers, a project and what is searched for.
struct ThreadList: Equatable, Sendable {
    var pinned: [ListedThread] = []
    var priority: [ListedThread] = []
    var running: [ListedThread] = []
    var threads: [ListedThread] = []
    var snoozed: [ListedThread] = []

    var isEmpty: Bool { pinned.isEmpty && priority.isEmpty && running.isEmpty && threads.isEmpty && snoozed.isEmpty }

    /// The computers a filter lets through: those picked that are still paired, or every one when none is.
    static func shown(_ computers: [ComputerThreads], picked: Set<String>) -> [ComputerThreads] {
        let kept = computers.filter { picked.contains($0.origin.absoluteString) }
        return kept.isEmpty ? computers : kept
    }

    /// `computers` are every paired one, since a row names its computer once there are several.
    init(_ computers: [ComputerThreads], picked: Set<String> = [], project: String? = nil, query: String = "") {
        let several = computers.count > 1
        let wanted = query.trimmingCharacters(in: .whitespaces)
        var parts = Self.shown(computers, picked: picked).map { computer in
            let away = several && computer.reach == .away
            func rows(_ entries: [MobileThreadEntry]) -> [ListedThread] {
                entries.compactMap { entry in
                    guard project == nil || entry.projectId == project else { return nil }
                    guard wanted.isEmpty || [entry.title, entry.headline ?? "", entry.projectName ?? "", several ? computer.name : ""].contains(where: { $0.localizedCaseInsensitiveContains(wanted) }) else { return nil }
                    return ListedThread(thread: entry, origin: computer.origin, computer: several ? computer.name : nil, away: away)
                }
            }
            var part = ThreadList()
            part.pinned = rows(computer.activity.pinned)
            part.priority = rows(computer.activity.priority)
            part.snoozed = rows(computer.activity.snoozed)
            /// A computer out of reach claims no work going on, so what it was running waits among the rest.
            part.running = away ? [] : rows(computer.activity.running)
            part.threads = away ? Self.merged([rows(computer.activity.running), rows(computer.activity.unpinned)], by: Self.newest) : rows(computer.activity.unpinned)
            return part
        }
        let leads = Set(parts.flatMap { part in part.all.filter { $0.thread.coordinator == true }.map(\.thread.id) })
        if !leads.isEmpty { for index in parts.indices { parts[index].drop(under: leads) } }
        pinned = parts.flatMap(\.pinned)
        priority = Self.merged(parts.map(\.priority), by: Self.newest)
        /// Rows at work keep the places their own computer gave them, so none moves while its run speaks.
        running = parts.flatMap(\.running)
        threads = Self.merged(parts.map(\.threads), by: Self.newest)
        snoozed = Self.merged(parts.map(\.snoozed)) { ($0.thread.snoozedUntil ?? .infinity) < ($1.thread.snoozedUntil ?? .infinity) }
    }

    private init() {}

    private var all: [ListedThread] { pinned + priority + running + threads + snoozed }

    /// Leaves out the threads a coordinator listed here speaks for from another computer.
    private mutating func drop(under leads: Set<String>) {
        for list in [\ThreadList.pinned, \.priority, \.running, \.threads, \.snoozed] {
            self[keyPath: list].removeAll { $0.thread.lead.map(leads.contains) == true }
        }
    }

    private static func newest(_ left: ListedThread, _ right: ListedThread) -> Bool { left.thread.lastActivityAt > right.thread.lastActivityAt }

    /// The lists as one, each keeping its own order: whichever next row goes `before` the others is taken.
    private static func merged(_ lists: [[ListedThread]], by before: (ListedThread, ListedThread) -> Bool) -> [ListedThread] {
        let lists = lists.filter { !$0.isEmpty }
        if lists.count < 2 { return lists.first ?? [] }
        var next = Array(repeating: 0, count: lists.count)
        var merged: [ListedThread] = []
        merged.reserveCapacity(lists.reduce(0) { $0 + $1.count })
        while true {
            var best: Int?
            for index in lists.indices where next[index] < lists[index].count {
                if best.map({ before(lists[index][next[index]], lists[$0][next[$0]]) }) ?? true { best = index }
            }
            guard let best else { return merged }
            merged.append(lists[best][next[best]])
            next[best] += 1
        }
    }

    /// The projects worth narrowing to: those with threads on the computers shown, the most recently
    /// active first, and the one already chosen.
    static func projects(_ computers: [ComputerThreads], picked: Set<String> = [], chosen: String?) -> [ListedProject] {
        shown(computers, picked: picked).flatMap { computer in
            computer.projects.filter { !$0.threads.isEmpty || $0.projectId == chosen }.map { group in
                (project: ListedProject(id: group.projectId ?? "", name: group.name, origin: computer.origin, computer: computers.count > 1 ? computer.name : nil), at: group.threads.map(\.lastActivityAt).max() ?? 0)
            }
        }
        .sorted { $0.at > $1.at }
        .map(\.project)
    }

    /// Where a thread started from the list begins: the project it is narrowed to, else wherever a
    /// thread was last active on a computer that can take one, those shown first.
    static func start(_ computers: [ComputerThreads], picked: Set<String> = [], chosen: String?) -> (origin: URL, project: MobileProjectGroup?)? {
        let shown = shown(computers, picked: picked)
        if let chosen {
            for computer in shown { if let group = computer.projects.first(where: { $0.projectId == chosen }) { return (computer.origin, group) } }
        }
        let live = shown.filter { $0.reach == .live }
        let ready = live.isEmpty ? computers.filter { $0.reach == .live } : live
        let from = ready.isEmpty ? shown : ready
        var latest: (origin: URL, project: MobileProjectGroup, at: Double)?
        for computer in from {
            for group in computer.groups {
                for entry in group.threads where latest == nil || entry.lastActivityAt > latest!.at { latest = (computer.origin, group, entry.lastActivityAt) }
            }
        }
        if let latest { return (latest.origin, latest.project.projectId == nil ? nil : latest.project) }
        return from.first.map { ($0.origin, nil) }
    }
}
