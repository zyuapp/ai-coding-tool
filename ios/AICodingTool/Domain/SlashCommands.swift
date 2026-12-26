import Foundation

/// One of the engine's slash commands or enabled skills, as the desktop's "/" menu lists it.
struct SlashCommand: Decodable, Equatable, Identifiable, Sendable {
    var name: String
    var description: String
    var argumentHint: String
    var aliases: [String]?
    /// A skill, which can also go with every message to the engine.
    var skill: Bool?

    var id: String { name }

    /// The description's first sentence, so a row stays short.
    var summary: String {
        let trimmed = description.trimmingCharacters(in: .whitespacesAndNewlines)
        let end = trimmed.range(of: #"[.!?](\s|$)"#, options: .regularExpression)
        var sentence = end.map { String(trimmed[..<$0.lowerBound]) + String(trimmed[$0].prefix(1)) } ?? trimmed
        if let parenthesis = sentence.range(of: #"\s+\([^)]*\)[.!?]?$"#, options: .regularExpression) { sentence.removeSubrange(parenthesis) }
        return sentence
    }
}

/// What the computer answers for a "/" menu: its commands, or why it has none to give.
struct CommandDiscovery: Decodable, Sendable {
    var status: String
    var commands: [SlashCommand]?
}

/// The `/word` the caret sits at the end of: what follows the "/", and where the token lies in the draft.
struct SlashToken: Equatable {
    var query: String
    var range: Range<String.Index>
}

enum SlashCommands {
    /// The `/word` ending at the caret, or at the draft's end without one. A "/" only starts one at the
    /// draft's start or after whitespace, which keeps paths and URLs from opening the menu.
    static func token(in draft: String, caret: String.Index? = nil) -> SlashToken? { token("/", in: draft, caret: caret) }

    static func token(_ mark: Character, in draft: String, caret: String.Index?) -> SlashToken? {
        let end = caret.flatMap { $0 <= draft.endIndex ? String.Index($0, within: draft) : nil } ?? draft.endIndex
        let head = draft[..<end]
        guard let slash = head.lastIndex(where: { $0 == mark || $0.isWhitespace }), head[slash] == mark else { return nil }
        guard slash == draft.startIndex || draft[draft.index(before: slash)].isWhitespace else { return nil }
        return SlashToken(query: draft[draft.index(after: slash)..<end].lowercased(), range: slash..<end)
    }

    /// The commands whose name or an alias starts with the query, in the computer's order.
    static func matching(_ commands: [SlashCommand], _ query: String) -> [SlashCommand] {
        commands.filter { command in
            command.name.lowercased().hasPrefix(query) || (command.aliases ?? []).contains { $0.lowercased().hasPrefix(query) }
        }
    }

    /// The draft with the token replaced by the picked command, and the caret after it, ready for its arguments.
    static func inserting(_ command: SlashCommand, into draft: String, at token: SlashToken) -> (draft: String, caret: String.Index) {
        inserting("/\(command.name)", into: draft, at: token)
    }

    static func inserting(_ word: String, into draft: String, at token: SlashToken) -> (draft: String, caret: String.Index) {
        let rest = draft[token.range.upperBound...]
        let spaced = rest.first?.isWhitespace == true
        let before = String(draft[..<token.range.lowerBound]) + word + (spaced ? String(rest.prefix(1)) : " ")
        let result = before + (spaced ? rest.dropFirst() : rest)
        return (result, result.index(result.startIndex, offsetBy: before.count))
    }
}
