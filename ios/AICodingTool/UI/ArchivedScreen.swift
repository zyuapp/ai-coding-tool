import SwiftUI

/// The archived threads of the computers the list shows, newest first, each put back in the list with
/// Restore. They are read on request and again whenever a computer's count of them moves.
struct ArchivedScreen: View {
    var model: PhoneModel
    @Environment(\.palette) private var palette
    @State private var read: [URL: [MobileArchivedThread]] = [:]
    @State private var problem: String?
    @State private var restoring: Set<String> = []
    @State private var now = Date()
    @State private var clearing = false

    private struct Row: Identifiable {
        var thread: MobileArchivedThread
        var line: PhoneConnection
        var id: String { thread.id }
    }

    private var lines: [PhoneConnection] {
        ThreadList.shown(model.computers.threads, picked: model.pickedComputers).compactMap { model.computers.line($0.origin) }
    }

    /// What the computers answered, or nil before any has.
    private var rows: [Row]? {
        let answered = lines.filter { $0.origin.map { read[$0] != nil } ?? false }
        if answered.isEmpty { return nil }
        return answered.flatMap { line in (read[line.origin!] ?? []).map { Row(thread: $0, line: line) } }.sorted { $0.thread.archivedAt > $1.thread.archivedAt }
    }

    var body: some View {
        List {
            if let rows {
                if rows.isEmpty {
                    ContentUnavailableView("Nothing Archived", systemImage: "archivebox", description: Text("Archived threads stay here for 5 days."))
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .padding(.top, 60)
                } else {
                    ForEach(rows) { row($0) }
                    Text("Archived threads stay for 5 days, then your computer deletes them.")
                        .font(.footnote)
                        .foregroundStyle(palette.muted)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .padding(.top, 4)
                }
            } else if let problem {
                ContentUnavailableView {
                    Label("Couldn't Read the Archive", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(problem)
                } actions: {
                    Button("Try Again") { Task { await load() } }.foregroundStyle(palette.accent)
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .padding(.top, 60)
            } else {
                HStack {
                    Spacer()
                    Spinner(size: 20, color: palette.muted)
                    Spacer()
                }
                .padding(.top, 80)
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .screenBackground(palette)
        .notice(model)
        .navigationTitle("Archived")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !clearable.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { clearing = true } label: { Label("Clear Archive", systemImage: "trash") }.tint(palette.ink)
                }
            }
        }
        .confirmationDialog("Delete \(count) for good?", isPresented: $clearing, titleVisibility: .visible) {
            Button("Delete \(count.capitalized)", role: .destructive) { for line in clearable { line.send(.taskClearArchive(localOnly: true)) } }
        }
        .refreshable { await load() }
        .task(id: lines.map { "\($0.threads.archived ?? -1):\($0.threads.reach == .live)" }) {
            now = Date()
            await load()
        }
        .onChange(of: lines.map(\.state.returned?.requestId)) { _, _ in
            for line in lines {
                if let returned = line.state.returned, returned.command.kind == .taskRestore, let taskId = returned.command.taskId { restoring.remove(taskId) }
            }
        }
    }

    /// The computers in reach with something archived that take clearing it from a phone.
    private var clearable: [PhoneConnection] {
        lines.filter { line in line.live && line.view.settings != nil && line.origin.flatMap { read[$0]?.isEmpty } == false }
    }

    private var count: String {
        let threads = clearable.reduce(0) { $0 + ($1.origin.flatMap { read[$0]?.count } ?? 0) }
        return threads == 1 ? "1 thread" : "\(threads) threads"
    }

    private func load() async {
        await withTaskGroup(of: Void.self) { group in
            for line in lines where line.live { group.addTask { await load(line) } }
        }
    }

    private func load(_ line: PhoneConnection) async {
        guard let origin = line.origin else { return }
        do {
            let threads = try await line.query(.archived).decode([MobileArchivedThread].self)
            let gone = Set((read[origin] ?? []).map(\.id)).subtracting(threads.map(\.id))
            read[origin] = threads
            problem = nil
            restoring.subtract(gone)
        } catch {
            if read[origin] == nil { problem = error.localizedDescription }
        }
    }

    private func row(_ row: Row) -> some View {
        let thread = row.thread
        let busy = restoring.contains(thread.id)
        return HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(thread.title)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Text("\(thread.projectName ?? "No project")\(model.computers.several ? " · \(row.line.name)" : "") · \(Format.deletesIn(thread.deletesAt, now: now))")
                    .font(.footnote)
                    .foregroundStyle(palette.muted)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            Button {
                restoring.insert(thread.id)
                row.line.send(.restore(thread.id))
            } label: {
                ZStack {
                    Text("Restore").opacity(busy ? 0 : 1)
                    if busy { Spinner(size: 15, color: palette.accent) }
                }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.accent)
                .padding(.horizontal, 14)
                .frame(height: 32)
                .background(palette.accentChip, in: Capsule())
            }
            .buttonStyle(.target)
            .disabled(busy || model.computers.several && !row.line.live)
            .accessibilityLabel(busy ? "Restoring \(thread.title)" : "Restore \(thread.title)")
        }
        .padding(.vertical, 8)
        .listRowBackground(Color.clear)
        .listRowSeparatorTint(palette.lineSoft)
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            Button {
                restoring.insert(thread.id)
                row.line.send(.restore(thread.id))
            } label: { Label("Restore", systemImage: "arrow.uturn.backward") }
                .tint(palette.accent)
        }
    }
}
