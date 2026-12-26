import Foundation

/// What goes with a message's words: pictures as data URLs, files, and the passages it quotes.
struct Enclosed: Equatable, Sendable {
    var pictures: [String] = []
    var files: [OutgoingFile] = []
    var quotes: [Annotation] = []

    var isEmpty: Bool { pictures.isEmpty && files.isEmpty && quotes.isEmpty }
}

extension Enclosed {
    /// What a send the computer turned down was carrying.
    init(returned command: JSONValue) {
        pictures = command["attachments"]?.arrayValue?.compactMap { $0["source"]?.stringValue } ?? []
        files = command["files"]?.arrayValue?.compactMap { file in
            guard let name = file["name"]?.stringValue, let data = file["data"]?.stringValue else { return nil }
            return OutgoingFile(name: name, data: data)
        } ?? []
        quotes = command["annotations"]?.arrayValue?.compactMap { quote in
            guard let id = quote["id"]?.stringValue, let words = quote["quote"]?.stringValue else { return nil }
            return Annotation(id: id, quote: words, note: quote["note"]?.stringValue ?? "", anchor: nil)
        } ?? []
    }
}
