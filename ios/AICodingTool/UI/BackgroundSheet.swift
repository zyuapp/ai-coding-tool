import SwiftUI

/// What the thread keeps running beside its conversation, above it while anything is live.
struct BackgroundStrip: View {
    var items: [MobileBackgroundItem]
    var onOpen: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: 10) {
                GlyphDisc(symbol: "square.stack.3d.up.fill", size: 30)
                VStack(alignment: .leading, spacing: 1) {
                    Text("Running in background").font(.subheadline.weight(.semibold)).foregroundStyle(palette.ink)
                    Text(BackgroundWork.summary(items)).font(.footnote).foregroundStyle(palette.muted).lineLimit(1)
                }
                Spacer(minLength: 0)
                RunningMark()
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(palette.quiet)
            }
            .strip()
        }
        .buttonStyle(.press)
        .padding(.horizontal, Space.card)
        .padding(.vertical, Space.xs)
        .accessibilityHint("Shows its subagents and processes")
    }
}

/// The thread's workflows, processes and subagents, as the desktop's session panel lists them. Each live one can be stopped.
struct BackgroundSheet: View {
    var taskId: String
    var items: [MobileBackgroundItem]
    var connection: PhoneConnection
    /// Whether a subagent and a workflow open to what they did, which older desktops can't tell.
    var opens: Bool
    var onStop: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var stopping: MobileBackgroundItem?

    var body: some View {
        let live = items.filter(\.live)
        let done = items.filter { !$0.live }
        SheetFrame(title: "Background") {
            List {
                if items.isEmpty {
                    Text("Nothing running.").foregroundStyle(palette.muted).listRowBackground(Color.clear)
                }
                if !live.isEmpty {
                    Section { ForEach(live) { row($0) } } header: { SectionLabel("Running") }
                }
                if !done.isEmpty {
                    Section { ForEach(done) { row($0) } } header: { SectionLabel("Finished") }
                }
            }
            .navigationDestination(for: String.self) { id in
                if let item = items.first(where: { $0.id == id }) {
                    if item.kind == "workflow" {
                        WorkflowPage(taskId: taskId, item: item, connection: connection) { stopping = item }
                    } else {
                        SubagentPage(taskId: taskId, item: item, connection: connection) { stopping = item }
                    }
                } else {
                    Text("This work is no longer in the thread.").foregroundStyle(palette.muted)
                }
            }
        } actions: {
            SheetClose { dismiss() }
        }
        .presentationDetents([.medium, .large])
        .confirmationDialog(stopping.map { "Stop \($0.title)?" } ?? "", isPresented: Binding(get: { stopping != nil }, set: { if !$0 { stopping = nil } }), titleVisibility: .visible, presenting: stopping) { item in
            Button("Stop", role: .destructive) { onStop(item.id) }
        } message: { item in
            Text(item.kind == "agent" ? "The thread keeps running." : "The thread keeps running, without this \(item.kind == "workflow" ? "workflow" : "process").")
        }
    }

    @ViewBuilder private func row(_ item: MobileBackgroundItem) -> some View {
        if opens, item.kind == "agent" || item.kind == "workflow" {
            NavigationLink(value: item.id) { line(item) }.sheetRow()
        } else {
            line(item).sheetRow()
        }
    }

    private func line(_ item: MobileBackgroundItem) -> some View {
        HStack(spacing: 12) {
            GlyphDisc(symbol: BackgroundWork.symbol(item.kind), size: 30, live: item.live)
            VStack(alignment: .leading, spacing: 2) {
                Text(item.title).foregroundStyle(palette.ink).lineLimit(2)
                Text(item.detail).font(.footnote).foregroundStyle(item.status == "failed" ? palette.danger : palette.muted).lineLimit(2)
            }
            Spacer(minLength: 0)
            trailing(item)
        }
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder private func trailing(_ item: MobileBackgroundItem) -> some View {
        if item.stopping == true {
            Spinner(size: 15, color: palette.muted).accessibilityLabel("Stopping")
        } else if item.stoppable {
            Button { stopping = item } label: {
                Image(systemName: "stop.fill")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(palette.danger)
                    .frame(width: 32, height: 32)
                    .background(palette.dangerSurface, in: Circle())
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.target)
            .accessibilityLabel("Stop \(item.title)")
        } else {
            switch item.status {
            case "completed": Image(systemName: "checkmark.circle.fill").foregroundStyle(palette.success).accessibilityLabel("Completed")
            case "failed": Image(systemName: "xmark.circle.fill").foregroundStyle(palette.danger).accessibilityLabel("Failed")
            case "stopped": Image(systemName: "stop.circle").foregroundStyle(palette.muted).accessibilityLabel("Stopped")
            case "idle": Image(systemName: "pause.circle").foregroundStyle(palette.muted).accessibilityLabel("Idle")
            default: RunningMark()
            }
        }
    }
}
