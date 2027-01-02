import SwiftUI

/// One subagent whole: what it was asked, what it runs on, and its log, followed while it works.
struct SubagentPage: View {
    var taskId: String
    var item: MobileBackgroundItem
    var connection: PhoneConnection
    var onStop: () -> Void
    @Environment(\.palette) private var palette
    @State private var read: MobileSubagentRead?
    @State private var problem: String?
    @State private var limit = 60
    @State private var pinned = true

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Space.l) {
                    if let read {
                        AgentHeading(title: read.title, detail: read.detail, status: read.status)
                        FactRows(facts: read.facts)
                        if let prompt = read.prompt {
                            Fold(label: "Prompt", symbol: "text.quote", text: prompt)
                        }
                        if let summary = read.summary { MarkdownView(text: summary) }
                        if read.omitted > 0 {
                            Button { limit *= 2 } label: {
                                ActionLabel(title: "Show \(min(read.omitted, limit)) Earlier", symbol: "chevron.up", prominent: false)
                            }
                            .buttonStyle(.press)
                        }
                        ForEach(read.steps) { step in
                            if step.kind == "tool" {
                                Fold(label: step.title ?? "Tool", symbol: "wrench.adjustable", text: step.text, tool: true)
                            } else if step.kind == "message" {
                                Fold(label: "Follow-up", symbol: "text.quote", text: step.text)
                            } else {
                                MarkdownView(text: step.text)
                            }
                        }
                        if item.live {
                            WorkingLine(label: read.steps.isEmpty ? "Waiting for activity" : "Working")
                        } else if read.steps.isEmpty {
                            Text("It left no log.").font(.footnote).foregroundStyle(palette.muted)
                        }
                    } else {
                        ReadingLine(problem: problem)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, Space.page)
                .padding(.vertical, Space.l)
            }
            .onScrollPhaseChange { _, phase in
                if phase == .interacting { pinned = false }
            }
            .onChange(of: read?.mark) { _, _ in
                if item.live, pinned { reader.scrollTo("end", anchor: .bottom) }
            }
        }
        .sheetPage("Subagent", palette: palette)
        .toolbar { StopItem(item: item, onStop: onStop) }
        .task(id: "\(item.live):\(limit):\(connection.live)") {
            await reread(live: item.live) {
                let answer = try await connection.query(.subagent(taskId: taskId, id: item.id, limit: limit, seen: read?.mark))
                if answer != .null { read = try answer.decode(MobileSubagentRead.self) }
                problem = nil
            } failed: { problem = $0 }
        }
    }
}

/// One workflow: how far each phase has come, when each agent ran, and what it came back with.
struct WorkflowPage: View {
    var taskId: String
    var item: MobileBackgroundItem
    var connection: PhoneConnection
    var onStop: () -> Void
    @Environment(\.palette) private var palette
    @State private var read: MobileWorkflowRead?
    @State private var problem: String?

    var body: some View {
        List {
            if let read {
                Section {
                    VStack(alignment: .leading, spacing: Space.m) {
                        AgentHeading(title: read.title, detail: read.detail, status: read.status)
                        HStack(alignment: .top, spacing: 0) {
                            stat("\(read.done)/\(read.total)", "Agents")
                            stat(Format.tokens(read.tokens), "Tokens")
                            stat("\(read.toolCalls)", "Tool calls")
                            if read.failed > 0 { stat("\(read.failed)", "Failed", tone: palette.danger) }
                        }
                        UsageBar(share: read.total == 0 ? 0 : read.done * 100 / read.total, warns: false)
                    }
                    .padding(.vertical, Space.xs)
                    .sheetRow()
                    if let summary = read.summary {
                        MarkdownView(text: summary).sheetRow()
                    }
                }
                if read.groups.isEmpty {
                    Text("Waiting for its first agents…").foregroundStyle(palette.muted).listRowBackground(Color.clear)
                }
                ForEach(read.groups) { group in
                    Section {
                        ForEach(group.agents, id: \.index) { agent in
                            NavigationLink {
                                WorkflowAgentPage(taskId: taskId, workflow: item, agent: agent, connection: connection)
                            } label: {
                                WorkflowAgentRow(agent: agent)
                            }
                            .sheetRow()
                        }
                    } header: {
                        HStack {
                            SectionLabel(group.title)
                            Spacer(minLength: 0)
                            SectionLabel("\(group.agents.filter { ["done", "error"].contains($0.state) }.count)/\(group.agents.count)")
                        }
                    }
                }
            } else {
                ReadingLine(problem: problem).listRowBackground(Color.clear)
            }
        }
        .sheetPage("Workflow", palette: palette)
        .toolbar { StopItem(item: item, onStop: onStop) }
        .task(id: "\(item.live):\(connection.live)") {
            await reread(live: item.live) {
                read = try await connection.query(.workflow(taskId: taskId, id: item.id, agent: nil)).decode(MobileWorkflowRead.self)
                problem = nil
            } failed: { problem = $0 }
        }
    }

    private func stat(_ value: String, _ label: String, tone: Color? = nil) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(value).font(.title3.weight(.semibold).monospacedDigit()).foregroundStyle(tone ?? palette.ink).contentTransition(.numericText())
            Text(label).font(.caption).foregroundStyle(palette.muted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// An agent of a workflow: its name and what it does, over when it waited and ran on the workflow's clock.
private struct WorkflowAgentRow: View {
    var agent: MobileWorkflowAgent
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: Space.s) {
                AgentMark(status: agent.state)
                Text(agent.label).foregroundStyle(palette.ink).lineLimit(1)
                Spacer(minLength: Space.s)
                Text([agent.tokens.map(Format.tokens), agent.ran].compactMap { $0 }.joined(separator: " · "))
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(palette.muted)
                    .lineLimit(1)
                    .layoutPriority(1)
            }
            if !agent.note.isEmpty {
                Text(agent.note).font(.footnote).foregroundStyle(agent.state == "error" ? palette.danger : palette.muted).lineLimit(2)
            }
            GeometryReader { box in
                let unit = box.size.width / 100
                ZStack(alignment: .leading) {
                    Capsule().fill(palette.ink.opacity(0.07))
                    if let queue = agent.bar.queue {
                        Capsule().fill(palette.ink.opacity(0.16)).frame(width: max(queue.width * unit, 2)).offset(x: queue.left * unit)
                    }
                    if let run = agent.bar.run {
                        Capsule().fill(tone).frame(width: max(run.width * unit, 3)).offset(x: run.left * unit)
                    }
                }
            }
            .frame(height: 4)
            .accessibilityHidden(true)
        }
        .padding(.vertical, 2)
    }

    private var tone: Color {
        switch agent.state {
        case "done": palette.success
        case "error": palette.danger
        case "stopped": palette.muted
        default: palette.accent
        }
    }
}

/// What one agent of a workflow was given, and what it came back with.
private struct WorkflowAgentPage: View {
    var taskId: String
    var workflow: MobileBackgroundItem
    var agent: MobileWorkflowAgent
    var connection: PhoneConnection
    @Environment(\.palette) private var palette
    @State private var read: MobileWorkflowAgentRead?
    @State private var problem: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Space.l) {
                AgentHeading(title: agent.label, detail: agent.state == "done" ? "Done" : agent.note, status: agent.state)
                if let read {
                    FactRows(facts: read.facts)
                    part("Last tool", read.lastTool)
                    part("Prompt", read.prompt)
                    if let error = read.error {
                        part("Error", error)
                    } else {
                        part("Result", read.result ?? (agent.state == "done" ? "Returned nothing" : "Pending"))
                    }
                } else {
                    ReadingLine(problem: problem)
                }
            }
            .padding(.horizontal, Space.page)
            .padding(.vertical, Space.l)
        }
        .sheetPage("Agent", palette: palette)
        .task(id: "\(workflow.live):\(connection.live)") {
            await reread(live: workflow.live) {
                read = try await connection.query(.workflow(taskId: taskId, id: workflow.id, agent: agent.index)).decode(MobileWorkflowRead.self).agent
                problem = nil
            } failed: { problem = $0 }
        }
    }

    @ViewBuilder private func part(_ title: String, _ text: String?) -> some View {
        if let text {
            VStack(alignment: .leading, spacing: Space.s) {
                SectionLabel(title)
                CodeText(text: text)
                    .padding(Space.m)
                    .background(palette.ink.opacity(0.05), in: RoundedRectangle(cornerRadius: Radius.block, style: .continuous))
            }
        }
    }
}

/// Runs `ask` now, and every two seconds while the work it reads about goes on.
private func reread(live: Bool, _ ask: () async throws -> Void, failed: (String) -> Void) async {
    while !Task.isCancelled {
        do { try await ask() } catch is CancellationError { return } catch { failed(error.localizedDescription) }
        guard live else { return }
        try? await Task.sleep(for: .seconds(2))
    }
}

private struct StopItem: ToolbarContent {
    var item: MobileBackgroundItem
    var onStop: () -> Void

    var body: some ToolbarContent {
        if item.stoppable || item.stopping == true {
            ToolbarItem(placement: .primaryAction) {
                Button(item.stopping == true ? "Stopping…" : "Stop", role: .destructive, action: onStop).disabled(item.stopping == true)
            }
        }
    }
}

private struct AgentHeading: View {
    var title: String
    var detail: String
    var status: String
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            Text(title).font(.headline).foregroundStyle(palette.ink).textSelection(.enabled)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                AgentMark(status: status)
                Text(detail).font(.footnote).foregroundStyle(palette.muted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// How a subagent, a workflow or one of its agents stands.
private struct AgentMark: View {
    var status: String
    @Environment(\.palette) private var palette

    var body: some View {
        switch status {
        case "completed", "done": Image(systemName: "checkmark.circle.fill").font(.footnote).foregroundStyle(palette.success).accessibilityLabel("Completed")
        case "failed", "error": Image(systemName: "xmark.circle.fill").font(.footnote).foregroundStyle(palette.danger).accessibilityLabel("Failed")
        case "stopped": Image(systemName: "stop.circle").font(.footnote).foregroundStyle(palette.muted).accessibilityLabel("Stopped")
        case "queued": Image(systemName: "clock").font(.footnote).foregroundStyle(palette.muted).accessibilityLabel("Waiting")
        default: RunningMark()
        }
    }
}

private struct FactRows: View {
    var facts: [MobileFact]
    @Environment(\.palette) private var palette

    var body: some View {
        if !facts.isEmpty {
            VStack(spacing: Space.s) {
                ForEach(facts, id: \.label) { fact in
                    HStack(alignment: .firstTextBaseline, spacing: Space.l) {
                        Text(fact.label).foregroundStyle(palette.muted)
                        Spacer(minLength: 0)
                        Text(fact.value).foregroundStyle(palette.ink).multilineTextAlignment(.trailing)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            .font(.subheadline)
        }
    }
}

/// What a subagent was asked, or a tool it used, opening to its whole text.
private struct Fold: View {
    var label: String
    var symbol: String
    var text: String
    /// Whether `text` is what a tool was given, whose beginning tells it from the others.
    var tool = false
    @Environment(\.palette) private var palette
    @State private var open = false

    var body: some View {
        let input = tool ? ApprovalPreview(detail: text) : nil
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.glide) { open.toggle() }
            } label: {
                HStack(spacing: Space.s) {
                    Image(systemName: symbol).font(.caption.weight(.semibold)).foregroundStyle(palette.muted)
                    Text(label).font(.footnote.weight(.semibold)).foregroundStyle(palette.mutedStrong).lineLimit(1).layoutPriority(1)
                    if let input, !open {
                        Text(input.subject ?? String(input.plain.prefix(120)).replacing("\n", with: " "))
                            .font(.caption.monospaced())
                            .foregroundStyle(palette.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.down").font(.caption2.weight(.bold)).foregroundStyle(palette.quiet).rotationEffect(.degrees(open ? 180 : 0))
                }
                .padding(.horizontal, Space.m)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.target)
            .accessibilityValue(open ? "Expanded" : "Collapsed")
            if open {
                Group {
                    if let input { ApprovalPreviewView(preview: input) } else { CodeText(text: text) }
                }
                .padding([.horizontal, .bottom], Space.m)
                .transition(.opacity)
            }
        }
        .background(palette.ink.opacity(0.05), in: RoundedRectangle(cornerRadius: Radius.block, style: .continuous))
    }
}

private struct CodeText: View {
    var text: String
    @Environment(\.palette) private var palette

    var body: some View {
        Text(text)
            .font(.footnote.monospaced())
            .foregroundStyle(palette.codeInk)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ReadingLine: View {
    var problem: String?
    @Environment(\.palette) private var palette

    var body: some View {
        Group {
            if let problem { Text(problem).font(.subheadline).foregroundStyle(palette.muted) } else { Spinner(size: 20) }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, Space.l)
    }
}
