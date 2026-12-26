import Foundation

/// A terminal's lines as this phone holds them, kept up to date by the pages the computer sends.
struct TerminalLines: Equatable {
    /// The most lines kept, which is what the computer keeps of a terminal's history.
    static let limit = 5_000

    private(set) var lines: [[TerminalRun]] = []
    /// The computer's number for the first line held.
    private(set) var first = 0
    private(set) var seen: TerminalSeen?
    private(set) var rows = 0
    private(set) var applicationKeys = false
    private(set) var bracketedPaste = false
    private var cursorLine: TerminalCursor?

    /// Whether a full-screen program is drawing, which keeps no history to scroll through.
    var alternate: Bool { seen?.alternate == true }

    /// Where the cursor is among the lines held, or nil while the program hides it.
    var cursor: TerminalCursor? {
        guard let cursorLine, lines.indices.contains(cursorLine.line - first) else { return nil }
        return TerminalCursor(line: cursorLine.line - first, column: cursorLine.column)
    }

    mutating func take(_ page: TerminalPage) {
        let kept = page.reset ? 0 : min(max(0, page.from - first), lines.count)
        if page.reset || kept < page.from - first { first = page.from - kept }
        lines.replaceSubrange(kept..., with: page.lines)
        seen = TerminalSeen(sequence: page.sequence, top: page.top, cols: page.cols, alternate: page.alternate)
        rows = page.rows
        applicationKeys = page.applicationKeys
        bracketedPaste = page.bracketedPaste
        cursorLine = page.cursor
        guard lines.count > Self.limit else { return }
        first += lines.count - Self.limit
        lines.removeFirst(lines.count - Self.limit)
    }

    /// Everything held as plain text, without the empty lines below the last one printed.
    var text: String {
        let printed = lines.map { line in line.map(\.text).joined().replacing(#/\s+$/#, with: "") }
        let last = printed.lastIndex { !$0.isEmpty } ?? -1
        return printed[...last].joined(separator: "\n")
    }

    /// What a paste sends: line ends as Return sends them, marked as pasted for a program that asked to be told.
    func pasted(_ text: String) -> String {
        let lines = text.replacing("\r\n", with: "\r").replacing("\n", with: "\r")
        return bracketedPaste ? "\u{1b}[200~\(lines.replacing("\u{1b}[201~", with: ""))\u{1b}[201~" : lines
    }
}

extension TerminalRun {
    var width: Int { cells ?? text.utf16.count }
}

/// A key that types no character of its own.
enum SpecialKey: Hashable {
    case escape, tab, backTab, enter, backspace, up, down, left, right, home, end, pageUp, pageDown

    /// What a terminal is sent for it.
    func terminal(applicationKeys: Bool) -> String {
        let arrow = applicationKeys ? "\u{1b}O" : "\u{1b}["
        return switch self {
        case .escape: "\u{1b}"
        case .tab: "\t"
        case .backTab: "\u{1b}[Z"
        case .enter: "\r"
        case .backspace: "\u{7f}"
        case .up: "\(arrow)A"
        case .down: "\(arrow)B"
        case .right: "\(arrow)C"
        case .left: "\(arrow)D"
        case .home: "\(arrow)H"
        case .end: "\(arrow)F"
        case .pageUp: "\u{1b}[5~"
        case .pageDown: "\u{1b}[6~"
        }
    }

    /// The name a web page knows it by, for the keys a page is sent.
    var browser: String? {
        switch self {
        case .escape: "Escape"
        case .tab: "Tab"
        case .enter: "Enter"
        case .backspace: "Backspace"
        case .up: "ArrowUp"
        case .down: "ArrowDown"
        case .left: "ArrowLeft"
        case .right: "ArrowRight"
        case .backTab, .home, .end, .pageUp, .pageDown: nil
        }
    }

    /// Its USB HID usage, which a simulated device's keyboard sends.
    var usage: Double? {
        switch self {
        case .enter: 40
        case .escape: 41
        case .backspace: 42
        case .tab: 43
        case .home: 74
        case .pageUp: 75
        case .end: 77
        case .pageDown: 78
        case .right: 79
        case .left: 80
        case .down: 81
        case .up: 82
        case .backTab: nil
        }
    }
}

/// What Control turns a character into: Control-C is 3, as C is the third letter.
func controlCharacter(_ character: Character) -> String? {
    guard let ascii = character.uppercased().first?.asciiValue else { return nil }
    switch ascii {
    case 0x40...0x5f: return String(UnicodeScalar(ascii - 0x40))
    case 0x20: return "\0"
    case 0x3f: return "\u{7f}"
    default: return nil
    }
}

extension MobileTerminal {
    /// Its title, short enough for a menu: the folder alone where the shell titles itself "user@host:folder".
    var name: String {
        guard let match = title.wholeMatch(of: #/[^\s@]+@[^\s:]+:\s*(.+)/#) else { return title }
        let folder = String(match.1)
        return folder.split(separator: "/").last.map(String.init) ?? folder
    }
}
