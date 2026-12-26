import SwiftUI

/// One tool call in a thread, by its place in the whole transcript.
struct ToolStep: Identifiable, Hashable {
    var taskId: String
    var index: Int
    var at: Double
    var title: String

    var id: String { "\(taskId):\(index)" }
}

/// Everything a tool was given, read when it opens: the transcript carries only the argument that tells it apart.
struct ToolStepSheet: View {
    var step: ToolStep
    var connection: PhoneConnection
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var preview: ApprovalPreview?
    @State private var problem: String?

    var body: some View {
        SheetFrame(title: step.title) {
            ScrollView {
                Group {
                    if let preview {
                        ApprovalPreviewView(preview: preview)
                    } else if let problem {
                        Text(problem).font(.subheadline).foregroundStyle(palette.muted)
                    } else {
                        Spinner(size: 20)
                    }
                }
                .frame(maxWidth: .infinity, alignment: preview == nil ? .center : .leading)
                .padding(Space.page)
            }
        } actions: {
            SheetClose { dismiss() }
            if let preview {
                ToolbarItem(placement: .primaryAction) { CopyItem(text: preview.plain) }
            }
        }
        .presentationDetents([.medium, .large])
        .task(id: connection.live) {
            guard preview == nil else { return }
            problem = nil
            do {
                let text = try await connection.query(.toolInput(taskId: step.taskId, index: step.index, at: step.at)).decode(ToolInput.self).text
                if text.isEmpty { problem = "Nothing more was recorded of this step." } else { preview = ApprovalPreview(detail: text) }
            } catch is CancellationError {
            } catch {
                problem = error.localizedDescription
            }
        }
    }

    private struct ToolInput: Decodable { var text: String }
}

/// Copies, and says it did where it was tapped.
struct CopyItem: View {
    var text: String
    @State private var copied = false

    var body: some View {
        Button {
            UIPasteboard.general.string = text
            copied = true
        } label: {
            Image(systemName: copied ? "checkmark" : "square.on.square").contentTransition(.symbolEffect(.replace))
        }
        .accessibilityLabel(copied ? "Copied" : "Copy")
        .sensoryFeedback(.success, trigger: copied) { _, now in now }
        .task(id: copied) {
            guard copied else { return }
            try? await Task.sleep(for: .seconds(1.6))
            copied = false
        }
    }
}

/// What a tool does, drawn as the action it is: a command, a file's new content, or the lines an edit swaps.
struct ApprovalPreviewView: View {
    var preview: ApprovalPreview
    @Environment(\.palette) private var palette

    var body: some View {
        switch preview {
        case .command(let command):
            code("$ " + command)
        case .file(let path, let content):
            VStack(alignment: .leading, spacing: Space.s) {
                location(path)
                code(content)
            }
        case .edit(let path, let removed, let added):
            VStack(alignment: .leading, spacing: Space.s) {
                location(path)
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(removed.enumerated()), id: \.offset) { _, line in change(line, added: false) }
                    ForEach(Array(added.enumerated()), id: \.offset) { _, line in change(line, added: true) }
                }
                .clipShape(RoundedRectangle(cornerRadius: Radius.chip, style: .continuous))
            }
        case .fields(let fields):
            VStack(alignment: .leading, spacing: Space.m) {
                ForEach(fields, id: \.name) { field in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(field.name).font(.caption.weight(.semibold)).foregroundStyle(palette.muted)
                        code(field.value)
                    }
                }
            }
        case .raw(let detail):
            code(detail)
        }
    }

    private func location(_ path: String) -> some View {
        Text(path)
            .font(.caption.monospaced())
            .foregroundStyle(palette.muted)
            .lineLimit(1)
            .truncationMode(.head)
    }

    private func code(_ text: String) -> some View {
        Text(text)
            .font(.footnote.monospaced())
            .foregroundStyle(palette.codeInk)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func change(_ line: String, added: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(added ? "+" : "−").foregroundStyle(added ? palette.success : palette.danger)
            Text(line.isEmpty ? " " : line).foregroundStyle(palette.ink)
            Spacer(minLength: 0)
        }
        .font(.footnote.monospaced())
        .padding(.horizontal, Space.s)
        .padding(.vertical, 2)
        .background(added ? palette.diffAddSurface : palette.diffDeleteSurface)
    }
}
