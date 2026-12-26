import Foundation

enum PlainText {
    /// A reply as it reads on screen: links as their words and no emphasis marks, with code left as written.
    static func reading(_ markdown: String) -> String {
        var fenced = false
        return markdown.components(separatedBy: "\n").compactMap { line -> String? in
            if line.drop(while: { $0 == " " }).hasPrefix("```") {
                fenced.toggle()
                return nil
            }
            guard !fenced else { return line }
            let words = line.replacing(#/^\s{0,3}#{1,6}\s+/#, with: "")
            guard let read = try? AttributedString(markdown: words, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) else { return words }
            return String(read.characters)
        }.joined(separator: "\n")
    }
}
