import SwiftUI

/// Reads one shell's screen from the computer for as long as it is watched, and types into it.
@MainActor
@Observable
final class TerminalReader {
    let terminalId: String
    private(set) var held = TerminalLines()
    private(set) var problem: String?
    /// Whether the computer runs no such shell.
    private(set) var gone = false
    /// The size this screen has room for, which the shell keeps for as long as it is read here.
    private(set) var fit: TerminalFit?
    @ObservationIgnored private let by = UUID().uuidString
    @ObservationIgnored private var fitting: Task<Void, Never>?
    @ObservationIgnored private let model: PhoneModel
    /// The most one `terminal.input` carries, kept under what the computer takes.
    @ObservationIgnored private let typist = Typist(limit: 16_000)

    /// How long to leave the line alone after a page, so a shell printing without end does not fill it.
    private static let pause: Duration = .milliseconds(60)
    /// How often a shell the computer has yet to start is asked for before it is taken to be gone.
    private static let patience = 6

    init(terminalId: String, model: PhoneModel) {
        self.terminalId = terminalId
        self.model = model
        typist.send = { [weak self] in self?.send($0) }
    }

    func follow() async {
        var missing = 0
        while !Task.isCancelled {
            guard model.live else {
                try? await Task.sleep(for: .milliseconds(200))
                continue
            }
            do {
                let page = try await model.connection.query(.terminal(terminalId: terminalId, seen: held.seen, fit: fit)).decode(TerminalPage?.self)
                if Task.isCancelled { return }
                problem = nil
                missing = page == nil ? missing + 1 : 0
                gone = missing >= Self.patience
                if let page, page.sequence != held.seen?.sequence || page.cols != held.seen?.cols || page.rows != held.rows {
                    held.take(page)
                }
                try? await Task.sleep(for: page == nil ? .milliseconds(400) : Self.pause)
            } catch {
                if Task.isCancelled { return }
                problem = model.live ? error.localizedDescription : nil
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    func type(_ text: String) { if model.live { typist.type(text) } }

    func press(_ key: SpecialKey, times: Int = 1) {
        guard model.live, times > 0 else { return }
        typist.flush()
        send(String(repeating: key.terminal(applicationKeys: held.applicationKeys), count: min(times, 200)))
    }

    func paste(_ text: String) {
        guard model.live else { return }
        typist.type(held.pasted(text))
        typist.flush()
    }

    private func send(_ data: String) { if model.live { model.send(.terminalInput(terminalId: terminalId, data: data)) } }

    /// Fits the shell to this phone's screen, once the screen has stopped changing.
    func fit(cols: Int, rows: Int) {
        let next = TerminalFit(cols: cols, rows: rows, by: by)
        fitting?.cancel()
        guard fit != nil else { return fit = next }
        fitting = Task {
            try? await Task.sleep(for: .milliseconds(120))
            if !Task.isCancelled, fit != next { fit = next }
        }
    }

    func leave() {
        fitting?.cancel()
        typist.flush()
    }
}

/// The thread's shells on the computer, one at a time.
struct TerminalScreen: View {
    var model: PhoneModel
    @State private var chosen: String?
    /// The shells there were when this phone asked for another, whose newcomer it shows.
    @State private var before: Set<String>?
    @State private var closing: MobileTerminal?
    @Environment(\.palette) private var palette

    private var thread: MobileThreadView? { model.view.thread }
    private var terminals: [MobileTerminal] { thread?.dock?.terminals ?? [] }
    private var terminal: MobileTerminal? { terminals.first { $0.id == chosen } ?? terminals.last }

    private var subtitle: String? {
        [thread?.title, model.state.connection != .live ? model.state.connection.label : nil].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        Group {
            if let terminal {
                TerminalPane(model: model, terminal: terminal) { restart(terminal) }.id(terminal.id)
            } else {
                ContentUnavailableView {
                    Label(before == nil ? "No Terminal" : "Starting a Shell", systemImage: "terminal")
                } description: {
                    Text("A shell on your computer, in this thread's folder.")
                } actions: {
                    if before == nil {
                        Button { start() } label: { ActionLabel(title: "New Terminal", symbol: "plus", enabled: model.live).frame(maxWidth: 220) }
                            .buttonStyle(.press)
                            .disabled(!model.live)
                    } else {
                        Spinner(size: 18)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .screenBackground(palette)
        .notice(model)
        .navigationTitle(terminal?.name ?? "Terminal")
        .navigationBarTitleDisplayMode(.inline)
        .barSubtitle(subtitle)
        .toolbar {
            if #unavailable(iOS 26) { LegacyBarTitle(title: terminal?.name ?? "Terminal", subtitle: subtitle) }
            ToolbarItem(placement: .topBarTrailing) { menu }
        }
        .confirmationDialog("Close \(closing?.name ?? "this terminal")?", isPresented: Binding(get: { closing != nil }, set: { if !$0 { closing = nil } }), titleVisibility: .visible, presenting: closing) { terminal in
            Button("Close Terminal", role: .destructive) { model.send(.terminalClose(terminalId: terminal.id)) }
        } message: { _ in
            Text("What it is running ends now.")
        }
        .onAppear {
            if let terminal { chosen = terminal.id } else if model.live { start() }
        }
        .onChange(of: terminals.map(\.id)) { _, ids in
            guard let before, let added = ids.first(where: { !before.contains($0) }) else { return }
            chosen = added
            self.before = nil
        }
        .onChange(of: model.state.returned?.requestId) { if [.terminalOpen, .terminalRestart].contains(model.state.returned?.command.kind) { before = nil } }
    }

    private func start() {
        guard let thread else { return }
        before = Set(terminals.map(\.id))
        model.send(.terminalOpen(taskId: thread.id))
    }

    /// The fresh shell takes the old one's place here too.
    private func restart(_ terminal: MobileTerminal) {
        guard let thread else { return }
        before = Set(terminals.map(\.id))
        model.send(.terminalRestart(terminalId: terminal.id, taskId: thread.id))
    }

    private var menu: some View {
        Menu {
            if terminals.count > 1 {
                Picker("Terminal", selection: Binding(get: { terminal?.id ?? "" }, set: { chosen = $0 })) {
                    ForEach(terminals) { item in
                        Label(item.name, systemImage: item.running ? "terminal" : "stop.circle").tag(item.id)
                    }
                }
            }
            Section {
                Button { start() } label: { Label("New Terminal", systemImage: "plus") }
                if let terminal {
                    Button { restart(terminal) } label: { Label("Restart Shell", systemImage: "arrow.clockwise") }
                    Button(role: .destructive) { if terminal.running { closing = terminal } else { model.send(.terminalClose(terminalId: terminal.id)) } } label: { Label("Close Terminal", systemImage: "xmark") }
                }
            }
            .disabled(!model.live)
        } label: {
            Label("Terminals", systemImage: terminals.count > 1 ? "square.on.square" : "ellipsis")
        }
        .tint(palette.ink)
    }
}

private struct TerminalPane: View {
    var model: PhoneModel
    var terminal: MobileTerminal
    var onRestart: () -> Void
    @State private var reader: TerminalReader
    @State private var typing = false
    @State private var controlling = false
    @State private var followed = 0
    @State private var reading = false
    @AppStorage("terminal.text") private var fontSize = 12.0
    @Environment(\.palette) private var palette
    @Environment(\.scenePhase) private var phase

    init(model: PhoneModel, terminal: MobileTerminal, onRestart: @escaping () -> Void) {
        self.model = model
        self.terminal = terminal
        self.onRestart = onRestart
        _reader = State(initialValue: TerminalReader(terminalId: terminal.id, model: model))
    }

    var body: some View {
        TerminalCanvas(
            held: reader.held, fontSize: fontSize, focused: typing, followed: followed,
            onFit: { reader.fit(cols: $0, rows: $1) },
            onTap: { typing = true },
            onHold: { if !reader.held.lines.isEmpty { reading = true } },
            onScroll: { lines in reader.press(lines > 0 ? .up : .down, times: abs(lines)) },
            onZoom: { fontSize = min(22, max(7, ($0 * 2).rounded() / 2)) }
        )
        .overlay { if reader.held.seen == nil, !reader.gone { Spinner(size: 18) } }
        .background {
            KeyField(active: $typing, onText: type, onPaste: paste, onKey: press, onControl: { control($0) }).frame(width: 1, height: 1).opacity(0.02)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 0) {
                if let note { standing(note) }
                KeyBar(keys: KeyBar.Key.shell, typing: $typing, controlling: controlling, enabled: model.live && terminal.running, onKey: bar)
            }
            .background(palette.sunken)
        }
        .task(id: Watch(active: phase == .active, fit: reader.fit)) { if phase == .active { await reader.follow() } }
        .onDisappear { reader.leave() }
        .sheet(isPresented: $reading) { OutputSheet(title: terminal.name, text: reader.held.text) }
    }

    /// What a read of the shell depends on, begun again when either changes.
    private struct Watch: Equatable {
        var active: Bool
        var fit: TerminalFit?
    }

    /// Why nothing can be typed, with the way back when there is one.
    private var note: String? {
        if let error = terminal.error { return error }
        if !terminal.running { return terminal.exitCode.map { $0 == 0 ? "The shell exited." : "The shell exited with code \($0)." } ?? "The shell exited." }
        if reader.gone { return "This shell is no longer running." }
        return reader.problem
    }

    private func standing(_ note: String) -> some View {
        HStack(spacing: Space.m) {
            Text(note).font(.subheadline).foregroundStyle(palette.inkDim).frame(maxWidth: .infinity, alignment: .leading)
            if !terminal.running || reader.gone {
                Button("Restart", action: onRestart)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.accent)
                    .frame(minHeight: 44)
                    .buttonStyle(.target)
                    .disabled(!model.live)
            }
        }
        .padding(.horizontal, Space.l)
        .frame(minHeight: 44)
    }

    private func type(_ text: String) {
        followed += 1
        if controlling, let first = text.first {
            control(first)
            if text.count > 1 { reader.type(String(text.dropFirst())) }
            return
        }
        reader.type(text)
    }

    private func control(_ character: Character) {
        controlling = false
        if let code = controlCharacter(character) { reader.type(code) }
    }

    private func press(_ key: SpecialKey) {
        followed += 1
        controlling = false
        reader.press(key)
    }

    private func paste(_ text: String) {
        followed += 1
        reader.paste(text)
    }

    private func bar(_ key: KeyBar.Key) {
        switch key {
        case .special(let special, _, _): press(special)
        case .text(let text): type(text)
        case .control:
            controlling.toggle()
            if controlling { typing = true }
        case .interrupt: control("c")
        case .paste: if let text = UIPasteboard.general.string, !text.isEmpty { paste(text) }
        }
    }
}

/// What the shell has printed, as text to select, search and copy.
private struct OutputSheet: View {
    var title: String
    var text: String
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            SelectableText(text: text, ink: UIColor(palette.ink))
                .ignoresSafeArea(edges: .bottom)
                .background(palette.canvas)
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    SheetClose { dismiss() }
                    ToolbarItem(placement: .primaryAction) {
                        Button { UIPasteboard.general.string = text } label: { Label("Copy All", systemImage: "square.on.square") }
                    }
                }
        }
        .tint(palette.accent)
    }
}

private struct SelectableText: UIViewRepresentable {
    var text: String
    var ink: UIColor

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isFindInteractionEnabled = true
        view.dataDetectorTypes = .link
        view.backgroundColor = .clear
        view.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        view.textColor = ink
        view.textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 24, right: 12)
        view.alwaysBounceVertical = true
        view.text = text
        Task { @MainActor in view.scrollRangeToVisible(NSRange(location: (text as NSString).length, length: 0)) }
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) { view.textColor = ink }
}
