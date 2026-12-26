import Foundation

/// A thread the "@" menu offers: its title, and the handle a draft carries for it until it is sent.
struct Mention: Equatable, Identifiable {
    var id: String
    var title: String
    var project: String?
    var handle: String
}

/// Threads named in a message with "@", as the desktop's composer names them.
enum Mentions {
    /// Handles for the threads, newest first: a slug of the title, broken by the thread's id where two would share one.
    static func all(_ threads: [MobileThreadEntry], except current: String?) -> [Mention] {
        var taken = Set<String>()
        return threads.sorted { $0.lastActivityAt > $1.lastActivityAt }.compactMap { thread in
            guard thread.id != current else { return nil }
            let slug = slug(thread.title)
            let handle = taken.contains(slug) ? "\(slug)-\(thread.id.filter { $0.isLetter || $0.isNumber }.suffix(4).lowercased())" : slug
            taken.insert(handle)
            return Mention(id: thread.id, title: thread.title, project: thread.projectName, handle: handle)
        }
    }

    static func slug(_ title: String) -> String {
        let words = title.lowercased().filter { $0 != "'" && $0 != "\u{2019}" }
            .split { !($0.isASCII && ($0.isLetter || $0.isNumber)) }.prefix(4).joined(separator: "-").prefix(40)
        let trimmed = words.reversed().drop { $0 == "-" }.reversed()
        return trimmed.isEmpty ? "thread" : String(trimmed)
    }

    /// The `@word` ending at the caret. An "@" only starts one after whitespace, which keeps emails out.
    static func token(in draft: String, caret: String.Index? = nil) -> SlashToken? {
        SlashCommands.token("@", in: draft, caret: caret)
    }

    static func matching(_ mentions: [Mention], _ query: String) -> [Mention] {
        guard !query.isEmpty else { return mentions }
        return mentions.filter { mention in
            mention.handle.contains(query) || mention.title.lowercased().split { !$0.isLetter && !$0.isNumber }.contains { $0.hasPrefix(query) }
        }
    }

    /// The message as it is sent: every handle that names a thread turned into its link, the rest left as typed.
    static func expand(_ text: String, _ mentions: [Mention]) -> String {
        guard text.contains("@") else { return text }
        let byHandle = Dictionary(mentions.map { ($0.handle, $0) }, uniquingKeysWith: { first, _ in first })
        return text.replacing(#/(^|\s)@([^\s@]+)/#) { match in
            let token = match.output.2
            let trailing = token.reversed().prefix { ".,;:!?)]".contains($0) }.count
            guard let mention = byHandle[token.dropLast(trailing).lowercased()] else { return String(match.output.0) }
            return "\(match.output.1)\(MessageLink.thread(mention.id, title: mention.title))\(token.suffix(trailing))"
        }
    }
}
