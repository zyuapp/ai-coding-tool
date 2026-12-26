import Foundation

/// What a thread's review is on, and what has been ticked off in it.
struct Review: Equatable {
    var range: DiffRange = .uncommitted
    /// The branches picked on this phone. Until then the thread's own are compared.
    var branches: DiffRange?
    /// Files ticked off, by comparison and path, as they stood when they were.
    var viewed: [String: [String: String]] = [:]

    func isViewed(_ file: DiffFileSummary) -> Bool { viewed[range.key]?[file.path] == file.fingerprint }

    mutating func setViewed(_ file: DiffFileSummary, _ done: Bool) {
        viewed[range.key, default: [:]][file.path] = done ? file.fingerprint : nil
    }
}

/// Lines picked in one file to comment on, by the rows that bound them. Rows are named rather than
/// counted, so a patch read again either still has them or the pick is gone.
struct DiffPick: Equatable {
    var path: String
    var anchor: String
    var head: String

    init(path: String, row: String) {
        self.path = path
        anchor = row
        head = row
    }

    init?(_ comment: Annotation) {
        guard case .diff(_, let path, let start, let end, _) = comment.anchor else { return nil }
        self.path = path
        anchor = start
        head = end
    }

    /// The rows it covers. Nil once either end is gone, and where a hunk starts between them, since lines nobody saw are skipped there.
    func span(in rows: [DiffRow]) -> ClosedRange<Int>? {
        guard let from = rows.firstIndex(where: { $0.id == anchor }), let to = rows.firstIndex(where: { $0.id == head }) else { return nil }
        let span = min(from, to)...max(from, to)
        return rows[span].contains { $0.kind == .hunk } ? nil : span
    }

    /// The pick after another line is tapped: stretched to it, let go of when it was the only one, or started again where it cannot stretch.
    func tapping(_ row: DiffRow, path: String, in rows: [DiffRow]) -> DiffPick? {
        if self.path == path, anchor == row.id, head == row.id { return nil }
        var stretched = self
        stretched.head = row.id
        return self.path == path && stretched.span(in: rows) != nil ? stretched : DiffPick(path: path, row: row.id)
    }
}

extension Diff {
    /// The side of the comparison a run of lines is numbered on: the old one only when all of it was taken out.
    static func side(of rows: some Collection<DiffRow>) -> String { rows.allSatisfy { $0.kind == .delete } ? "old" : "new" }

    /// Which lines a run covers, as "L3" or "L3-L5".
    static func lines(_ rows: some Collection<DiffRow>) -> String {
        let old = side(of: rows) == "old"
        let numbers = rows.compactMap { old ? $0.oldLine : $0.newLine }
        guard let first = numbers.first, let last = numbers.last else { return "" }
        return first == last ? "L\(first)" : "L\(first)-L\(last)"
    }

    /// How picked lines reach the agent, as the desktop writes them: the file and its lines, then the lines with their marks.
    static func comment(on pick: DiffPick, rows: some Collection<DiffRow>, range: DiffRange, note: String, id: String) -> Annotation {
        let place = lines(rows)
        let body = rows.map { "\($0.kind == .add ? "+" : $0.kind == .delete ? "-" : " ")\($0.text)" }
        let quote = (["\(pick.path)\(place.isEmpty ? "" : ":\(place)")"] + body).joined(separator: "\n")
        return Annotation(id: id, quote: quote, note: note, anchor: .diff(comparison: range.key, path: pick.path, start: pick.anchor, end: pick.head, side: side(of: rows)))
    }
}

/// Commits a message names, as the desktop finds them: hashes alone in inline code.
enum CommitHash {
    /// The most one check may ask about.
    static let most = 64

    static func named(in text: String) -> [String] {
        guard text.contains("`") else { return [] }
        return text.matches(of: #/`([0-9a-fA-F]{7,40})`/#).map { String($0.output.1) }
    }
}

extension String {
    /// Its lines, whichever way they end.
    var codeLines: [Substring] { split(omittingEmptySubsequences: false) { $0 == "\n" || $0 == "\r\n" } }
}
