import SwiftUI

/// The goal a thread works toward, above its composer. Its words open out in place when they run past two lines.
struct GoalRow: View {
    var goal: MobileGoal
    var refused: String?
    var failure: String?
    var onClear: () -> Void
    @Environment(\.palette) private var palette
    @State private var open = false
    @State private var asking = false
    @State private var clearing = false

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            GlyphDisc(symbol: "target", size: 30)
            Button { withAnimation(.glide) { open.toggle() } } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(goal.objective)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(open ? 12 : 1)
                        .multilineTextAlignment(.leading)
                    Text(goal.detail)
                        .font(.caption)
                        .foregroundStyle(goal.blocked ? palette.danger : palette.muted)
                        .lineLimit(open ? 6 : 1)
                        .multilineTextAlignment(.leading)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.target)
            .accessibilityLabel("Goal: \(goal.objective), \(goal.detail)")
            .accessibilityHint(open ? "Folds the goal" : "Shows the whole goal")
            Button { asking = true } label: {
                HStack(spacing: 5) {
                    if clearing { Spinner(size: 11, color: palette.ink) }
                    Text("Clear")
                }
                .rowPill(palette)
            }
            .buttonStyle(.press)
            .disabled(clearing)
            .accessibilityLabel("Clear goal")
        }
        .composerRow(palette)
        .confirmationDialog("Clear this goal?", isPresented: $asking, titleVisibility: .visible) {
            Button("Clear Goal", role: .destructive) {
                clearing = true
                onClear()
            }
        } message: {
            Text("The thread stops working toward it.")
        }
        .releasing(clearing, refused: refused, failure: failure) { clearing = false }
    }
}

/// The context window once it runs high, with Compact beside it while the computer offers it.
struct ContextRow: View {
    var context: MobileContext
    var onCompact: () -> Void
    @Environment(\.palette) private var palette
    @State private var sent = false

    var body: some View {
        HStack(spacing: 10) {
            UsageRing(share: context.share, size: 18).padding(.leading, 6)
            Text("Context \(context.share)% full").font(.footnote).foregroundStyle(palette.inkDim)
            Spacer(minLength: 4)
            Button {
                sent = true
                onCompact()
            } label: {
                Text("Compact").rowPill(palette)
            }
            .buttonStyle(.press)
            .disabled(sent)
        }
        .composerRow(palette)
        .task(id: sent) {
            try? await Task.sleep(for: .seconds(8))
            if !Task.isCancelled { sent = false }
        }
    }
}

extension MobileContext {
    var share: Int { limit > 0 ? min(100, Int((Double(tokens) / Double(limit) * 100).rounded())) : 0 }
}

extension View {
    /// The band a row over the composer sits on.
    func composerRow(_ palette: Palette) -> some View {
        let shape = RoundedRectangle(cornerRadius: Radius.bubble, style: .continuous)
        return padding(.leading, Space.m)
            .padding(.trailing, Space.s)
            .padding(.vertical, 4)
            .background(palette.surface, in: shape)
            .overlay(shape.strokeBorder(palette.lineSoft))
            .padding(.horizontal, Space.card)
            .padding(.top, Space.s)
            .accessibilityElement(children: .contain)
    }

    /// The small button at the end of such a row.
    func rowPill(_ palette: Palette) -> some View {
        lineLimit(1)
            .fixedSize()
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(palette.ink)
            .padding(.horizontal, Space.m)
            .frame(minHeight: 34)
            .background(palette.raised, in: Capsule())
            .frame(minHeight: 44)
    }
}

/// The branches of a thread's checkout, or of the draft's project, read as the sheet opens. A name no branch has makes one.
struct BranchSheet: View {
    var model: PhoneModel
    /// Nil for the draft, which only records where its thread starts.
    var taskId: String?
    var title: String
    /// The branch already chosen, when it is not the one checked out.
    var chosen: String?
    /// Whether remote branches are offered, which can be compared with but not moved onto.
    var remotes = false
    var creates = true
    /// A choice over the branches that is none of them, picked as an empty name.
    var other: BranchList.Other?
    var onPick: (String, Bool) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var branches: BranchesResult?
    @State private var problem: String?
    @State private var query = ""

    var body: some View {
        SheetFrame(title: title) {
            BranchList(branches: branches, problem: problem, chosen: chosen, remotes: remotes, creates: creates, other: other, query: $query) { name, create in
                dismiss()
                onPick(name, create)
            }
        } actions: {
            SheetClose { dismiss() }
        }
        .presentationDetents([.medium, .large])
        .task(id: model.live) { await read() }
    }

    private func read() async {
        guard branches == nil else { return }
        problem = nil
        do {
            branches = try await model.connection.query(.branches(taskId: taskId)).decode(BranchesResult.self)
        } catch {
            problem = error.localizedDescription
        }
    }
}

struct BranchList: View {
    var branches: BranchesResult?
    var problem: String?
    var chosen: String?
    var remotes = false
    var creates = true
    var other: Other?
    @Binding var query: String
    var onPick: (String, Bool) -> Void
    @Environment(\.palette) private var palette

    struct Other { var label: String; var detail: String; var symbol: String }

    private var needle: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func matching(_ names: [String]) -> [String] {
        needle.isEmpty ? names : Matching.ranked(names, query: needle) { $0 }
    }

    var body: some View {
        List {
            switch branches {
            case .available(let local, let remote, let current):
                let known = local + (remotes ? remote : [])
                let picked = chosen ?? current
                if let other, needle.isEmpty {
                    Section { OptionRow(label: other.label, detail: other.detail, symbol: other.symbol, selected: picked == "") { onPick("", false) } }
                }
                if creates, !needle.isEmpty, !known.contains(needle) {
                    Section {
                        Button { onPick(needle.replacingOccurrences(of: " ", with: "-"), true) } label: {
                            Label("Create “\(needle.replacingOccurrences(of: " ", with: "-"))”", systemImage: "plus").foregroundStyle(palette.accent)
                        }
                        .sheetRow()
                    }
                }
                let locals = matching(local), others = remotes ? matching(remote) : []
                if !locals.isEmpty {
                    Section {
                        ForEach(locals, id: \.self) { name in
                            OptionRow(label: name, detail: name == current ? "Checked out" : nil, symbol: "arrow.triangle.branch", selected: name == picked) { onPick(name, false) }
                        }
                    } header: {
                        if !others.isEmpty { SectionLabel("Local") }
                    }
                }
                if !others.isEmpty {
                    Section {
                        ForEach(others, id: \.self) { name in
                            OptionRow(label: name, symbol: "cloud", selected: name == picked) { onPick(name, false) }
                        }
                    } header: {
                        SectionLabel("Remote")
                    }
                }
                if locals.isEmpty, others.isEmpty, !creates || needle.isEmpty {
                    note(needle.isEmpty ? "No branches yet" : "No branch matches")
                }
            case .error(let message):
                note(message)
            case nil:
                note(problem ?? "Reading branches…")
            }
        }
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: creates ? "Search or name a new branch" : "Search branches")
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
    }

    private func note(_ text: String) -> some View {
        Text(text).foregroundStyle(palette.muted).frame(maxWidth: .infinity).listRowBackground(Color.clear)
    }
}

/// A page of the review sheet that takes words before it starts, with the keyboard already up.
private struct ReviewForm<Field: View>: View {
    var title: String
    var enabled: Bool
    var action: () -> Void
    @ViewBuilder var field: Field
    @Environment(\.palette) private var palette
    @FocusState private var typing: Bool

    var body: some View {
        List {
            Section { field.focused($typing).sheetRow() }
            Section {
                Button(action: action) { ActionLabel(title: "Review", enabled: enabled) }
                    .buttonStyle(.press)
                    .disabled(!enabled)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
            }
        }
        .sheetPage(title, palette: palette)
        .onAppear { typing = true }
    }
}

/// What a review can look at, one step each, as the desktop's picker lists them.
struct ReviewSheet: View {
    var model: PhoneModel
    var taskId: String
    var engine: String
    var onReview: (ReviewTarget) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var branches: BranchesResult?
    @State private var problem: String?
    @State private var query = ""
    @State private var commit = ""
    @State private var instructions = ""

    private enum Step: Hashable {
        case base, commit, custom
    }

    private var sha: String { commit.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var validSha: Bool { (4...64).contains(sha.count) && sha.allSatisfy(\.isHexDigit) }
    private var asked: String { instructions.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        SheetFrame(title: "Review") {
            List {
                Section {
                    OptionRow(label: "Uncommitted changes", detail: "Staged, unstaged and new files", symbol: "checklist", selected: false) { start(.uncommittedChanges) }
                    step(.base, "Against a branch", "What this branch adds to another", "arrow.triangle.branch")
                    step(.commit, "One commit", "The changes a commit made", "smallcircle.filled.circle")
                    step(.custom, "Something else", "Tell \(engine) what to look at", "text.bubble")
                } footer: {
                    Text("\(engine) reads the changes and replies with what it finds.").foregroundStyle(palette.muted)
                }
            }
            .navigationDestination(for: Step.self) { step in
                switch step {
                case .base:
                    BranchList(branches: other, problem: problem, remotes: true, creates: false, query: $query) { name, _ in start(.baseBranch(branch: name)) }
                        .sheetPage("Compare with", palette: palette)
                        .task { await read() }
                case .commit:
                    ReviewForm(title: "Commit", enabled: validSha, action: { start(.commit(sha: sha, title: nil)) }) {
                        TextField("Commit hash", text: $commit)
                            .font(.body.monospaced())
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.go)
                            .onSubmit { if validSha { start(.commit(sha: sha, title: nil)) } }
                    }
                case .custom:
                    ReviewForm(title: "Instructions", enabled: !asked.isEmpty, action: { start(.custom(instructions: asked)) }) {
                        TextField("What should \(engine) look at?", text: $instructions, axis: .vertical).lineLimit(4...12)
                    }
                }
            }
        } actions: {
            SheetClose { dismiss() }
        }
        .presentationDetents([.medium, .large])
    }

    /// The branches less the one checked out, which there is nothing to compare with.
    private var other: BranchesResult? {
        guard case .available(let local, let remote, let current) = branches else { return branches }
        return .available(branches: local.filter { $0 != current }, remotes: remote.filter { $0 != current }, current: nil)
    }

    private func step(_ step: Step, _ label: String, _ detail: String, _ symbol: String) -> some View {
        NavigationLink(value: step) {
            HStack(spacing: 12) {
                Image(systemName: symbol).font(.body.weight(.medium)).frame(width: 26).foregroundStyle(palette.muted)
                VStack(alignment: .leading, spacing: 2) {
                    Text(label).foregroundStyle(palette.ink)
                    Text(detail).font(.footnote).foregroundStyle(palette.muted)
                }
            }
        }
        .sheetRow()
    }

    private func read() async {
        guard branches == nil else { return }
        do {
            branches = try await model.connection.query(.branches(taskId: taskId)).decode(BranchesResult.self)
        } catch {
            problem = error.localizedDescription
        }
    }

    private func start(_ target: ReviewTarget) {
        dismiss()
        onReview(target)
    }
}
