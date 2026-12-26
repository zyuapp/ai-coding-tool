import Foundation

/// Where a link in a message leads: a thread, a file on the computer, or the web.
enum MessageLink: Equatable {
    case thread(String)
    case file(path: String, line: Int?)
    case commit(String)
    case web(URL)

    private static let scheme = "aicodingtool"
    private static let threadPrefix = "aicodingtool://thread/"
    private static let fileScheme = "aicodingtool-file"
    private static let commitScheme = "aicodingtool-commit"

    /// Reads a destination as the desktop reads it: anything with no scheme of its own names a file, with
    /// an optional line after it.
    init?(_ destination: String) {
        let lowered = destination.lowercased()
        if lowered.hasPrefix(Self.threadPrefix) {
            let id = destination.dropFirst(Self.threadPrefix.count).prefix { $0 != "/" && $0 != "?" && $0 != "#" }
            guard !id.isEmpty else { return nil }
            self = .thread(String(id))
            return
        }
        if lowered.hasPrefix("http://") || lowered.hasPrefix("https://") {
            guard let url = URL(string: destination) else { return nil }
            self = .web(url)
            return
        }
        guard !destination.isEmpty, !destination.hasPrefix("#"), !destination.hasPrefix("//") else { return nil }
        let bare = lowered.hasPrefix("file://") ? String(destination.dropFirst("file://".count)) : destination
        guard let decoded = bare.removingPercentEncoding else { return nil }
        let suffix = decoded.range(of: #"(?::\d+(?::\d+)?|#L\d+(?:[-:C]?L?\d+)*)$"#, options: .regularExpression)
        let path = suffix.map { String(decoded[..<$0.lowerBound]) } ?? decoded
        guard !path.isEmpty, !path.hasSuffix("/") else { return nil }
        let windows = path.range(of: #"^[A-Za-z]:[\\/]"#, options: .regularExpression) != nil
        if !windows, path.range(of: #"^[A-Za-z][A-Za-z0-9+.-]*:"#, options: .regularExpression) != nil { return nil }
        let line = suffix.flatMap { Int(decoded[$0].drop { !$0.isNumber }.prefix { $0.isNumber }) } ?? 0
        self = .file(path: path, line: line > 0 ? line : nil)
    }

    /// The URL a tapped link hands over, which `init(url:)` reads back.
    var url: URL? {
        switch self {
        case .thread(let id): return URL(string: Self.threadPrefix + id)
        case .web(let url): return url
        case .commit(let hash): return URL(string: "\(Self.commitScheme)://\(hash)")
        case .file(let path, let line):
            var parts = URLComponents()
            parts.scheme = Self.fileScheme
            parts.host = "open"
            parts.queryItems = [URLQueryItem(name: "path", value: path)] + (line.map { [URLQueryItem(name: "line", value: String($0))] } ?? [])
            return parts.url
        }
    }

    init?(url: URL) {
        if url.scheme == Self.commitScheme {
            guard let hash = url.host() else { return nil }
            self = .commit(hash)
            return
        }
        guard url.scheme == Self.fileScheme else {
            self.init(url.absoluteString)
            return
        }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        guard let path = items?.first(where: { $0.name == "path" })?.value else { return nil }
        self = .file(path: path, line: items?.first { $0.name == "line" }?.value.flatMap(Int.init))
    }

    /// A thread's own link, as the desktop copies it.
    static func thread(_ id: String, title: String) -> String {
        "[\(title.filter { $0 != "[" && $0 != "]" })](\(threadPrefix)\(id))"
    }

    /// What a user typed, split at the thread links the composer wrote for them. Everything else stays as typed.
    static func pieces(_ text: String) -> [(text: String, link: MessageLink?)] {
        guard text.contains(threadPrefix) else { return [(text, nil)] }
        let written = #/\[([^\[\]]+)\]\(aicodingtool:\/\/thread\/([^\s()]+)\)|<aicodingtool:\/\/thread\/([^\s<>]+)>/#
        var pieces: [(String, MessageLink?)] = []
        var end = text.startIndex
        for match in text.matches(of: written) {
            if match.range.lowerBound > end { pieces.append((String(text[end..<match.range.lowerBound]), nil)) }
            let id = String(match.output.2 ?? match.output.3 ?? "")
            pieces.append((match.output.1.map(String.init) ?? "thread", .thread(id)))
            end = match.range.upperBound
        }
        if end < text.endIndex { pieces.append((String(text[end...]), nil)) }
        return pieces
    }
}
