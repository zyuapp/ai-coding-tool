import SwiftUI

/// A file a message names, and the line it points at.
struct FileReference: Identifiable, Hashable {
    var taskId: String
    var path: String
    var line: Int?

    var id: String { "\(taskId):\(path):\(line ?? 0)" }
    var name: String { path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? path }
}

/// A file on the computer, read when it opens: text with its line numbers, markdown as it reads, or a picture.
struct FileViewer: View {
    var file: FileReference
    var connection: PhoneConnection
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @AppStorage(WrapLines.key) private var wrap = true
    @State private var content: FileContent?
    @State private var problem: String?
    @State private var source = false
    @State private var attempt = 0
    /// A file this one links to.
    @State private var linked: FileReference?

    private var markdown: Bool { ["md", "markdown", "mdx"].contains((file.name as NSString).pathExtension.lowercased()) }

    var body: some View {
        NavigationStack {
            Group {
                switch content {
                case .text(_, let text, let truncated)? where markdown && !source && file.line == nil:
                    ScrollView {
                        VStack(alignment: .leading, spacing: Space.l) {
                            MarkdownView(text: text)
                            if truncated { cut }
                        }
                        .padding(Space.page)
                    }
                case .text(_, let text, let truncated)?:
                    FileText(text: text, line: file.line, wrap: wrap, truncated: truncated)
                case .image(_, let data, _)?:
                    if let image = Data(base64Encoded: data).flatMap(UIImage.init(data:)) {
                        ZoomableImage(image: image).ignoresSafeArea(edges: .bottom)
                    } else {
                        note("This picture can't be shown here.", symbol: "photo")
                    }
                case .binary(_, let bytes)?:
                    note("Not a text file · \(ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file))", symbol: "doc")
                case nil:
                    if let problem {
                        VStack(spacing: Space.l) {
                            note(problem, symbol: "exclamationmark.triangle")
                            Button { attempt += 1 } label: { ActionLabel(title: "Try Again", symbol: "arrow.clockwise", prominent: false).frame(maxWidth: 200) }.buttonStyle(.press)
                        }
                    } else {
                        Spinner(size: 20)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(palette.canvas)
            .navigationTitle(file.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetClose { dismiss() }
                if case .text(_, let text, _)? = content {
                    ToolbarItemGroup(placement: .primaryAction) {
                        Menu {
                            if markdown, file.line == nil {
                                Button(source ? "Show Formatted" : "Show Source", systemImage: source ? "doc.richtext" : "chevron.left.forwardslash.chevron.right") { source.toggle() }
                            }
                            Button(wrap ? "Scroll Long Lines" : "Wrap Long Lines", systemImage: "arrow.turn.down.left") { wrap.toggle() }
                            Button("Copy Contents", systemImage: "square.on.square") { UIPasteboard.general.string = text }
                            Button("Copy Path", systemImage: "link") { UIPasteboard.general.string = file.path }
                            ShareLink("Share", item: text)
                        } label: {
                            Image(systemName: "ellipsis")
                        }
                        .accessibilityLabel("File actions")
                    }
                }
            }
        }
        .tint(palette.accent)
        .environment(\.openURL, OpenURLAction(handler: follow))
        .sheet(item: $linked) { FileViewer(file: $0, connection: connection).environment(\.palette, palette) }
        .task(id: "\(attempt):\(connection.live)") {
            guard content == nil else { return }
            problem = nil
            do {
                content = try await connection.query(.file(taskId: file.taskId, path: file.path)).decode(FileContent.self)
            } catch is CancellationError {
            } catch {
                problem = error.localizedDescription
            }
        }
    }

    /// A link names another file from where this one is.
    private func follow(_ url: URL) -> OpenURLAction.Result {
        switch MessageLink(url: url) {
        case .file(let path, let line):
            let folder = (file.path as NSString).deletingLastPathComponent
            linked = FileReference(taskId: file.taskId, path: path.hasPrefix("/") || path.hasPrefix("~") ? path : (folder as NSString).appendingPathComponent(path), line: line)
            return .handled
        case .thread, .commit: return .discarded
        case .web, nil: return .systemAction
        }
    }

    private var cut: some View {
        Text("The rest of this long file is on your computer.").font(.footnote).foregroundStyle(palette.muted)
    }

    private func note(_ text: String, symbol: String) -> some View {
        VStack(spacing: Space.m) {
            Image(systemName: symbol).font(.title2).foregroundStyle(palette.quiet)
            Text(text).font(.subheadline).foregroundStyle(palette.muted).multilineTextAlignment(.center)
        }
        .padding(.horizontal, Space.xl)
    }
}

/// Text by the line, so a long file draws only what is on screen.
private struct FileText: View {
    var text: String
    var line: Int?
    var wrap: Bool
    var truncated: Bool
    @Environment(\.palette) private var palette

    var body: some View {
        let lines = text.codeLines
        let shown = lines.last?.isEmpty == true ? lines.dropLast() : lines[...]
        let gutter = CGFloat(String(max(shown.count, 1)).count) * 8 + 8
        ScrollViewReader { reader in
            ScrollView(wrap ? .vertical : [.vertical, .horizontal]) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(shown.enumerated()), id: \.offset) { index, words in
                        HStack(alignment: .firstTextBaseline, spacing: Space.m) {
                            Text("\(index + 1)").foregroundStyle(palette.quiet).frame(width: gutter, alignment: .trailing)
                            Text(words.isEmpty ? " " : String(words))
                                .foregroundStyle(palette.codeInk)
                                .lineLimit(wrap ? nil : 1)
                                .fixedSize(horizontal: !wrap, vertical: true)
                                .frame(maxWidth: wrap ? .infinity : nil, alignment: .leading)
                                .textSelection(.enabled)
                        }
                        .padding(.vertical, 1.5)
                        .padding(.trailing, Space.page)
                        .background(index + 1 == line ? palette.accentChip : .clear)
                        .id(index + 1)
                    }
                    if truncated {
                        Text("The rest of this long file is on your computer.")
                            .font(.footnote)
                            .foregroundStyle(palette.muted)
                            .padding(Space.page)
                    }
                }
                .font(.footnote.monospaced())
                .padding(.vertical, Space.s)
            }
            .onAppear {
                guard let line else { return }
                Task { @MainActor in reader.scrollTo(line, anchor: .center) }
            }
        }
    }
}
