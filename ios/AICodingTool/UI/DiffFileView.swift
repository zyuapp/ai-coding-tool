import SwiftUI

/// One file of a comparison: what happened to it, how much of it changed, and whether it is ticked off.
struct DiffFileHeader: View {
    var file: DiffFileSummary
    var open: Bool
    var viewed: Bool
    var comments: Int
    var onToggle: () -> Void
    var onViewed: (Bool) -> Void
    /// Nil for a file with no text to show.
    var onView: (() -> Void)?
    @Environment(\.palette) private var palette

    private var status: (letter: String, name: String, color: Color) {
        switch file.status {
        case "added", "untracked": ("A", "Added", palette.success)
        case "deleted": ("D", "Deleted", palette.danger)
        case "renamed": ("R", "Renamed", palette.info)
        default: ("M", "Modified", palette.warning)
        }
    }

    var body: some View {
        let (folder, name) = Diff.split(file.path)
        HStack(spacing: 0) {
            Button(action: onToggle) {
                HStack(spacing: Space.s) {
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(palette.quiet)
                        .rotationEffect(.degrees(open ? 90 : 0))
                        .frame(width: 12)
                    Text(status.letter)
                        .font(.caption2.weight(.heavy).monospaced())
                        .foregroundStyle(status.color)
                        .frame(width: 20, height: 20)
                        .background(status.color.opacity(0.16), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    VStack(alignment: .leading, spacing: 1) {
                        Text(name).font(.subheadline.weight(.medium)).foregroundStyle(viewed ? palette.muted : palette.ink).lineLimit(1).truncationMode(.middle)
                        if !folder.isEmpty {
                            Text(folder).font(.caption).foregroundStyle(palette.muted).lineLimit(1).truncationMode(.head)
                        }
                    }
                    Spacer(minLength: 4)
                    if comments > 0 {
                        Label("\(comments)", systemImage: "text.bubble.fill").labelStyle(.titleAndIcon).font(.caption.weight(.semibold)).foregroundStyle(palette.accent)
                    }
                    if file.binary {
                        Text("Binary").font(.caption.weight(.medium)).foregroundStyle(palette.muted)
                    } else {
                        Counts(additions: file.additions, deletions: file.deletions).opacity(viewed ? 0.6 : 1)
                    }
                }
                .padding(.leading, Space.m)
                .frame(minHeight: 52)
            }
            .buttonStyle(.target)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(file.path), \(status.name)\(file.binary ? "" : ", \(file.additions) added, \(file.deletions) removed")\(comments > 0 ? ", \(comments) commented" : "")")
            .accessibilityValue(open ? "Expanded" : "Collapsed")
            .accessibilityAddTraits(.isButton)
            Button { onViewed(!viewed) } label: {
                Image(systemName: viewed ? "checkmark.circle.fill" : "circle")
                    .font(.title3)
                    .foregroundStyle(viewed ? palette.success : palette.quietSoft)
                    .contentTransition(.symbolEffect(.replace))
                    .frame(width: 48, height: 52)
            }
            .buttonStyle(.target)
            .accessibilityLabel("Viewed")
            .accessibilityAddTraits(viewed ? .isSelected : [])
        }
        .background(palette.canvas)
        .contextMenu {
            if let onView { Button(action: onView) { Label("View File", systemImage: "doc.text") } }
            Button { UIPasteboard.general.string = file.path } label: { Label("Copy Path", systemImage: "square.on.square") }
            Button { onViewed(!viewed) } label: { Label(viewed ? "Mark as Not Viewed" : "Mark as Viewed", systemImage: viewed ? "circle" : "checkmark.circle") }
        }
    }
}

/// A file's lines, with the comments made on them under the lines they are about.
struct DiffFileBody: View {
    var file: DiffFileSummary
    var patch: ChangesScreen.Patch?
    var comments: [Annotation]
    var pick: DiffPick?
    var onTap: (DiffRow, [DiffRow]) -> Void
    var onComment: (Annotation) -> Void
    var onRetry: () -> Void
    @Environment(\.palette) private var palette
    @State private var whole = false
    @State private var viewport: CGFloat = 0
    @AppStorage(WrapLines.key) private var wrap = true

    /// A patch drawn whole would take a phone with it, so a long one is cut here until asked for.
    private static let rowCap = 1_500

    var body: some View {
        if file.binary {
            note("Binary file")
        } else {
            switch patch {
            case nil, .reading?: note("Reading the file…")
            case .tooLarge?: note("This file's patch is too large to read here.")
            case .failed(let message)?:
                VStack(spacing: Space.s) {
                    Text(message).font(.footnote).foregroundStyle(palette.danger)
                    Button("Try Again", action: onRetry).font(.footnote.weight(.semibold)).foregroundStyle(palette.accent).frame(minHeight: 44)
                }
                .frame(maxWidth: .infinity)
                .padding(Space.m)
            case .rows(let rows)? where rows.isEmpty:
                note(file.additions + file.deletions == 0 ? "No changes to the file's contents" : "Nothing to show for this comparison")
            case .rows(let rows)?: lines(rows)
            }
        }
    }

    /// A comment on the rows it covers, and the row it is shown under.
    private struct Placed { var comment: Annotation; var span: ClosedRange<Int> }

    private func lines(_ rows: [DiffRow]) -> some View {
        let drawn = whole ? rows[...] : rows.prefix(Self.rowCap)
        let measure = DiffLine.Measure(rows: drawn)
        let placed = comments.compactMap { comment in DiffPick(comment)?.span(in: rows).map { Placed(comment: comment, span: $0) } }
        let picked = pick?.span(in: rows)
        return VStack(spacing: 0) {
            if wrap {
                LazyVStack(alignment: .leading, spacing: 0) { list(drawn, rows, measure, placed, picked) }
            } else {
                ScrollView(.horizontal) {
                    LazyVStack(alignment: .leading, spacing: 0) { list(drawn, rows, measure, placed, picked) }
                        .frame(width: max(viewport, measure.width + 30), alignment: .leading)
                }
            }
            if rows.count > drawn.count {
                let hidden = rows.count - drawn.count
                Button("Show \(hidden) more \(hidden == 1 ? "line" : "lines")") { whole = true }
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(palette.accent)
                    .frame(maxWidth: .infinity, minHeight: 44)
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { viewport = $0 }
        .background(palette.sunken)
    }

    private func list(_ drawn: ArraySlice<DiffRow>, _ rows: [DiffRow], _ measure: DiffLine.Measure, _ placed: [Placed], _ picked: ClosedRange<Int>?) -> some View {
        ForEach(Array(zip(drawn.indices, drawn)), id: \.1.id) { index, row in
            VStack(alignment: .leading, spacing: 0) {
                DiffLine(row: row, gutter: measure.gutter, viewport: viewport, wrap: wrap, picked: picked?.contains(index) == true, noted: placed.contains { $0.span.contains(index) })
                    .contentShape(Rectangle())
                    .onTapGesture { onTap(row, rows) }
                ForEach(placed.filter { $0.span.upperBound == index }, id: \.comment.id) { item in
                    Button { onComment(item.comment) } label: {
                        Label { Text(item.comment.note.isEmpty ? "Quoted" : item.comment.note).multilineTextAlignment(.leading) } icon: { Image(systemName: "text.bubble.fill").foregroundStyle(palette.accent) }
                            .font(.footnote)
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, Space.m)
                            .padding(.vertical, 10)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .background(palette.raised, in: RoundedRectangle(cornerRadius: Radius.block, style: .continuous))
                            .padding(.horizontal, Space.s)
                            .padding(.vertical, 6)
                            .frame(width: viewport > 0 ? viewport : nil)
                    }
                    .buttonStyle(.press)
                    .accessibilityHint("Edits the comment")
                }
            }
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.footnote).foregroundStyle(palette.muted).frame(maxWidth: .infinity).padding(Space.m)
    }
}

/// Where a comment on the picked lines is written.
struct DiffCommentBar: View {
    /// The file and lines it is about.
    var place: String
    var single: Bool
    @Binding var note: String
    var editing: Bool
    var onRemove: () -> Void
    var onClear: () -> Void
    var onSave: () -> Void
    @Environment(\.palette) private var palette
    @FocusState private var focused: Bool

    private var ready: Bool { !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: Space.s) {
                Text(place).font(.footnote.weight(.semibold)).foregroundStyle(palette.ink).lineLimit(1).truncationMode(.middle)
                if single, !editing, !focused { Text("Tap another line to extend").font(.caption).foregroundStyle(palette.muted).lineLimit(1).layoutPriority(-1) }
                Spacer(minLength: 0)
                if editing { key("Remove Comment", "trash", palette.danger, onRemove) }
                key("Cancel", "xmark", palette.muted, onClear)
            }
            HStack(alignment: .bottom, spacing: Space.s) {
                TextField("What should change here?", text: $note, axis: .vertical)
                    .lineLimit(1...5)
                    .focused($focused)
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 11)
                    .background(palette.raised, in: RoundedRectangle(cornerRadius: Radius.row, style: .continuous))
                Button(action: onSave) {
                    Image(systemName: editing ? "checkmark" : "arrow.up")
                        .font(.body.weight(.bold))
                        .foregroundStyle(ready ? palette.accentInk : palette.quiet)
                        .frame(width: 44, height: 44)
                        .background(ready ? palette.accent : palette.raised, in: Circle())
                }
                .buttonStyle(.press)
                .disabled(!ready)
                .accessibilityLabel(editing ? "Save Comment" : "Comment")
            }
        }
        .padding(.leading, Space.page)
        .padding(.trailing, Space.m)
        .padding(.top, 2)
        .padding(.bottom, Space.s)
        .background(palette.menu)
        .overlay(alignment: .top) { palette.line.frame(height: 1) }
    }

    private func key(_ label: String, _ symbol: String, _ color: Color, _ action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(systemName: symbol).font(.footnote.weight(.semibold)).foregroundStyle(color).frame(width: 44, height: 44) }
            .buttonStyle(.target)
            .accessibilityLabel(label)
    }
}

/// The commit a review is on, and the way back to the thread's own changes.
struct CommitStrip: View {
    var hash: String
    var onClose: () -> Void
    @Environment(\.palette) private var palette
    @State private var copied = false

    var body: some View {
        HStack(spacing: 0) {
            Image(systemName: "smallcircle.filled.circle").font(.footnote.weight(.semibold)).foregroundStyle(palette.accent).padding(.trailing, Space.s)
            Text("Commit ").font(.subheadline).foregroundStyle(palette.muted) + Text(hash.prefix(7)).font(.subheadline.monospaced()).foregroundStyle(palette.ink)
            Spacer(minLength: Space.s)
            Button {
                UIPasteboard.general.string = hash
                copied = true
            } label: {
                Image(systemName: copied ? "checkmark" : "square.on.square").font(.footnote.weight(.semibold)).foregroundStyle(palette.muted).contentTransition(.symbolEffect(.replace)).frame(width: 44, height: 44)
            }
            .buttonStyle(.target)
            .accessibilityLabel(copied ? "Copied" : "Copy Hash")
            Button(action: onClose) {
                Image(systemName: "xmark").font(.footnote.weight(.semibold)).foregroundStyle(palette.muted).frame(width: 44, height: 44)
            }
            .buttonStyle(.target)
            .accessibilityLabel("Close Commit")
        }
        .padding(.leading, Space.m)
        .background(palette.surface, in: RoundedRectangle(cornerRadius: Radius.bubble, style: .continuous))
        .task(id: copied) {
            guard copied else { return }
            try? await Task.sleep(for: .seconds(1.4))
            copied = false
        }
    }
}

private struct DiffLine: View {
    var row: DiffRow
    var gutter: CGFloat
    var viewport: CGFloat
    var wrap: Bool
    /// Whether it is among the lines being commented on, or under a comment already made.
    var picked = false
    var noted = false
    @Environment(\.palette) private var palette

    /// The widths a patch draws at: each line-number column fits its longest number, and the rows run as wide as the longest line.
    struct Measure {
        var gutter: CGFloat
        var width: CGFloat

        init(rows: some Collection<DiffRow>) {
            let font = UIFont.monospacedSystemFont(ofSize: UIFont.preferredFont(forTextStyle: .caption1).pointSize, weight: .regular)
            let advance = ("0" as NSString).size(withAttributes: [.font: font]).width
            var widest: CGFloat = 0
            var highest = 0
            for row in rows where row.kind != .hunk {
                widest = max(widest, (row.text as NSString).size(withAttributes: [.font: font]).width)
                highest = max(highest, row.oldLine ?? 0, row.newLine ?? 0)
            }
            gutter = CGFloat(max(2, String(highest).count)) * advance + 12
            width = ceil(widest) + 2 * gutter + 14 + 16
        }
    }

    var body: some View {
        if row.kind == .hunk {
            HStack(spacing: 0) {
                WrappedLine(text: row.text, color: UIColor(palette.mutedStrong))
                    .frame(width: max(0, viewport - 26))
                    .padding(.leading, 10)
                    .padding(.trailing, 16)
                    .padding(.vertical, 6)
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(palette.hunkSurface)
        } else {
            HStack(alignment: .top, spacing: 0) {
                if wrap {
                    number(row.kind == .delete ? row.oldLine : row.newLine)
                } else {
                    number(row.oldLine)
                    number(row.newLine)
                }
                Text(row.kind == .add ? "+" : row.kind == .delete ? "−" : " ")
                    .foregroundStyle(row.kind == .add ? palette.success : row.kind == .delete ? palette.danger : palette.quiet)
                    .frame(width: 14)
                    .padding(.vertical, 2)
                if wrap {
                    WrappedLine(text: row.text.isEmpty ? " " : row.text, color: UIColor(palette.ink))
                        .padding(.trailing, 16)
                        .padding(.vertical, 2)
                } else {
                    Text(row.text.isEmpty ? " " : row.text)
                        .foregroundStyle(palette.ink)
                        .fixedSize()
                        .padding(.trailing, 12)
                        .padding(.vertical, 2)
                    Spacer(minLength: 0)
                }
            }
            .font(.caption.monospaced())
            .frame(maxWidth: .infinity, minHeight: 20, alignment: .leading)
            .background(picked ? palette.accentChip : row.kind == .add ? palette.diffAddSurface : row.kind == .delete ? palette.diffDeleteSurface : Color.clear)
            .overlay(alignment: .leading) { if picked || noted { palette.accent.frame(width: 3) } }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(spoken)
            .accessibilityAddTraits(picked ? [.isButton, .isSelected] : .isButton)
        }
    }

    private var spoken: String {
        let kind = row.kind == .add ? "added" : row.kind == .delete ? "removed" : "unchanged"
        return "Line \(row.newLine ?? row.oldLine ?? 0), \(kind): \(row.text.trimmingCharacters(in: .whitespaces))"
    }

    private func number(_ line: Int?) -> some View {
        Text(line.map(String.init) ?? "")
            .foregroundStyle(palette.quiet)
            .frame(width: gutter - 6, alignment: .trailing)
            .padding(.trailing, 6)
            .padding(.vertical, 2)
            .frame(maxHeight: .infinity, alignment: .top)
            .background(row.kind == .add ? palette.diffAddGutter : row.kind == .delete ? palette.diffDeleteGutter : palette.sunken)
            .accessibilityHidden(true)
    }
}

/// One diff line wrapped under its own indent, as `WrappedCode` wraps a block.
private struct WrappedLine: UIViewRepresentable {
    var text: String
    var color: UIColor

    static var font: UIFont {
        UIFont.monospacedSystemFont(ofSize: UIFont.preferredFont(forTextStyle: .caption1).pointSize, weight: .regular)
    }

    func makeUIView(context: Context) -> UILabel {
        let label = UILabel()
        label.numberOfLines = 0
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return label
    }

    func updateUIView(_ label: UILabel, context: Context) {
        label.attributedText = WrappedCode.styled(text, font: Self.font, color: color)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UILabel, context: Context) -> CGSize? {
        let width = proposal.width ?? 320
        return CGSize(width: width, height: ceil(uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height))
    }
}
