import Foundation

/// The commands and reads too large to send whole, each going in parts so the rest of what the phone
/// has to say goes between them, and the small ones that must not arrive before one of those.
struct UploadQueue {
    typealias Done = @MainActor (Bool) -> Void

    /// A message longer than this goes in parts of about this length, which then follows the pace of the line.
    static let firstPart = 16 * 1024
    static let smallestPart = 8 * 1024
    static let largestPart = 512 * 1024
    /// A part that arrived sooner than this could have been larger, and one that took longer held up what came after it.
    static let quickPart: Double = 1.5
    static let slowPart: Double = 3

    private struct Entry {
        var id: String
        var message: MobileClientMessage
        var text: String
        var done: Done?
        /// Where the first part the computer is not known to have starts, and that in UTF-16 units.
        var from: String.Index
        var at = 0
        /// The computer answered it with some of it still to go.
        var over = false
    }

    private var entries: [Entry] = []
    /// What is on its way: where in the first entry it ends, and its length.
    private var travelling: (end: String.Index, length: Int)?
    /// A command the line dropped in the middle of, which the computer keeps the start of for as long as the session lasts.
    private var cut: Entry?
    private var partLength = Self.firstPart

    var isEmpty: Bool { entries.isEmpty }

    /// Takes a message that is to go in parts or wait behind one that does. False for one free to go at once.
    mutating func take(_ message: MobileClientMessage, done: Done?) -> Bool {
        let id: String
        switch message {
        case .command(let requestId, _), .query(let requestId, _): id = requestId
        default: return false
        }
        if entries.contains(where: { $0.id == id }) { return true }
        if var kept = cut, kept.id == id {
            cut = nil
            kept.done = done
            entries.append(kept)
            return true
        }
        let text = message.text
        guard text.utf8.count > Self.firstPart || entries.contains(where: { Self.follows(message, $0.message) }) else { return false }
        entries.append(Entry(id: id, message: message, text: text, done: done, from: text.startIndex))
        return true
    }

    /// The next part to send, once the last one has arrived.
    mutating func next() -> String? {
        guard travelling == nil, let entry = entries.first else { return nil }
        let rest = entry.text[entry.from...]
        let end = rest.unicodeScalars.index(rest.startIndex, offsetBy: partLength, limitedBy: rest.endIndex) ?? rest.endIndex
        let part = String(rest[..<end])
        travelling = (end, part.utf16.count)
        if entry.at == 0, end == entry.text.endIndex { return entry.text }
        return MobileClientMessage.part(id: entry.id, at: entry.at, text: part, last: end == entry.text.endIndex).text
    }

    /// The part on its way has arrived, after so many seconds. Answers with whom to tell when it was a message's last.
    mutating func arrived(after seconds: Double) -> Done? {
        guard let part = travelling, !entries.isEmpty else { return nil }
        travelling = nil
        if seconds < Self.quickPart { partLength = min(Self.largestPart, partLength * 2) }
        if seconds > Self.slowPart { partLength = max(Self.smallestPart, partLength / 2) }
        entries[0].from = part.end
        entries[0].at += part.length
        return entries[0].over || part.end == entries[0].text.endIndex ? entries.removeFirst().done : nil
    }

    /// The computer has answered this command, so what is left of it need not go.
    mutating func settled(_ id: String) {
        if cut?.id == id { cut = nil }
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        if index == 0, travelling != nil { entries[0].over = true } else { entries.remove(at: index) }
    }

    /// The line is gone. Every command is sent again on the next one, and the one part-way there carries on.
    mutating func lineLost() -> [Done] {
        travelling = nil
        if let first = entries.first, first.at > 0, case .command = first.message { cut = first }
        defer { entries = [] }
        return entries.compactMap(\.done)
    }

    /// The computer no longer has the start of anything.
    mutating func forget() {
        cut = nil
    }

    /// Whether a command must not overtake an earlier one: that one names no thread, so what the phone
    /// has open decides where it goes, or both act on the same thread. Stopping a run never waits.
    private static func follows(_ message: MobileClientMessage, _ earlier: MobileClientMessage) -> Bool {
        guard case .command(_, let command) = message, case .command(_, let ahead) = earlier else { return false }
        if let kind = command.kind, MobileClient.momentCommands.contains(kind) { return false }
        guard let taskId = ahead.taskId else { return true }
        return command.taskId == taskId && command.kind != .taskSelect
    }
}
