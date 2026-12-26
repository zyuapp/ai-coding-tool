import SwiftUI

/// Where a thread says some words, newest first, each opening to what was said around it.
struct FindSheet: View {
    var model: PhoneModel
    var taskId: String
    var engine: String
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var query = ""
    @State private var read: (text: String, find: MobileFind)?
    @State private var problem: String?
    @State private var searching = true

    private var needle: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        SheetFrame(title: "Find in Thread") {
            List {
                if let read, !needle.isEmpty {
                    if read.find.found.isEmpty {
                        ContentUnavailableView.search(text: read.text).listRowBackground(Color.clear).listRowSeparator(.hidden)
                    } else {
                        Section {
                            ForEach(read.find.found, id: \.index) { found in
                                NavigationLink {
                                    FoundPage(model: model, taskId: taskId, engine: engine, found: found, needle: read.text)
                                } label: {
                                    row(found, needle: read.text)
                                }
                                .sheetRow()
                            }
                        } header: {
                            SectionLabel(read.find.capped ? "First \(read.find.matches) matches" : "\(read.find.matches) \(read.find.matches == 1 ? "match" : "matches")")
                        }
                    }
                } else if let problem {
                    Text(problem).foregroundStyle(palette.muted).listRowBackground(Color.clear)
                }
            }
            .searchable(text: $query, isPresented: $searching, placement: .navigationBarDrawer(displayMode: .always), prompt: "Find in this thread")
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
        } actions: {
            SheetClose { dismiss() }
        }
        .presentationDetents([.large])
        .task(id: "\(model.live):\(needle)") { await find() }
    }

    private func find() async {
        guard !needle.isEmpty else {
            read = nil
            return
        }
        try? await Task.sleep(for: .milliseconds(200))
        guard !Task.isCancelled else { return }
        do {
            let answer = try await model.connection.query(.find(taskId: taskId, text: String(needle.prefix(256)))).decode(MobileFind.self)
            guard !Task.isCancelled else { return }
            read = (needle, answer)
            problem = nil
        } catch is CancellationError {
        } catch {
            guard !Task.isCancelled else { return }
            read = nil
            problem = error.localizedDescription
        }
    }

    private func row(_ found: MobileFound, needle: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: Space.s) {
                Text(speaker(found.kind)).font(.caption.weight(.semibold)).foregroundStyle(palette.muted)
                if found.matches > 1 { Text("\(found.matches) matches").font(.caption).foregroundStyle(palette.quiet) }
                Spacer(minLength: 0)
                Text(Format.relativeTime(found.at, now: Date())).font(.caption.monospacedDigit()).foregroundStyle(palette.muted)
            }
            Text(marked(found.excerpt, needle)).font(.subheadline).foregroundStyle(palette.inkDim).lineLimit(3)
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    private func speaker(_ kind: String) -> String {
        switch kind {
        case "user": "You"
        case "assistant": model.catalog.engineLabel(engine)
        case "tool": "Tool"
        default: "Note"
        }
    }

    private func marked(_ excerpt: String, _ needle: String) -> AttributedString {
        var text = AttributedString(excerpt)
        var from = text.startIndex
        while let range = text[from...].range(of: needle, options: .caseInsensitive) {
            text[range].foregroundColor = palette.ink
            text[range].backgroundColor = palette.accentChip
            text[range].font = .subheadline.weight(.semibold)
            from = range.upperBound
        }
        return text
    }
}

/// The part of a thread a match was found in, read from the computer and opened at the match.
private struct FoundPage: View {
    var model: PhoneModel
    var taskId: String
    var engine: String
    var found: MobileFound
    var needle: String
    @Environment(\.palette) private var palette
    @State private var page: MobileThreadHistory?
    @State private var problem: String?
    @State private var step: ToolStep?

    /// How many messages after the match are read with it.
    private static let after = 40

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let page {
                        ForEach(Format.transcriptBlocks(page.messages, omitted: page.start)) { block in
                            Group {
                                switch block {
                                case .message(_, let message, _): MessageView(message: message, answer: false)
                                case .tools(_, let start, let calls):
                                    ToolRunView(engine: engine, calls: calls, open: holds(block, start: page.start), onOpen: { place, title in
                                        step = ToolStep(taskId: taskId, index: start + place, at: calls[place].at, title: title)
                                    })
                                }
                            }
                            .padding(Space.s)
                            .background(holds(block, start: page.start) ? palette.accentChip.opacity(0.55) : .clear, in: RoundedRectangle(cornerRadius: Radius.bubble, style: .continuous))
                            .padding(-Space.s)
                        }
                    } else if let problem {
                        Text(problem).foregroundStyle(palette.muted).frame(maxWidth: .infinity)
                    } else {
                        Spinner(size: 20).frame(maxWidth: .infinity)
                    }
                }
                .padding(.horizontal, Space.page)
                .padding(.vertical, Space.l)
            }
            .environment(\.pictureSource, PictureSource(taskId: taskId, store: model.pictures, connection: model.connection))
            .threadLinks(model, taskId: taskId)
            .hardTopEdge()
            .onChange(of: page?.start) { _, start in
                guard let page, let start, let block = Format.transcriptBlocks(page.messages, omitted: start).first(where: { holds($0, start: start) }) else { return }
                Task { @MainActor in reader.scrollTo(block.id, anchor: .center) }
            }
        }
        .background(palette.menu)
        .navigationTitle("“\(needle)”")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $step) { step in
            ToolStepSheet(step: step, connection: model.connection).environment(\.palette, palette)
        }
        .task(id: model.live) {
            guard page == nil else { return }
            problem = nil
            do {
                page = try await model.connection.query(.history(taskId: taskId, before: found.index + 1 + Self.after)).decode(MobileThreadHistory.self)
            } catch is CancellationError {
            } catch {
                problem = error.localizedDescription
            }
        }
    }

    private func holds(_ block: TranscriptBlock, start: Int) -> Bool {
        switch block {
        case .message(let key, _, _): key == "\(found.index)-\(Int64(found.at))"
        case .tools(_, let first, let calls): found.index >= first && found.index < first + calls.count
        }
    }
}
