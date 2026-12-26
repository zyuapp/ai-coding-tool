import SwiftUI

/// The pages the thread's browser panel holds on the computer, shown as pictures and touched through them.
struct BrowserScreen: View {
    var model: PhoneModel
    /// The page on screen. Nil once the user asks for a new one, until its address is typed.
    @State private var chosen: String?
    @State private var starting = false
    /// The pages there were when this phone opened another, whose newcomer it shows.
    @State private var before: Set<String>?
    /// The page's site, or its whole address while it is being edited.
    @State private var address = ""
    @State private var selection: TextSelection?
    @State private var typing = false
    @State private var typist = Typist(limit: 20_000)
    @State private var watch = RemoteWatch()
    /// Pages this phone asked to have loaded, each once.
    @State private var loaded: Set<String> = []
    /// How far a finger has moved the page since the computer was last told.
    @State private var scrolled = CGSize.zero
    @State private var scrolledAt = Date.distantPast
    @State private var space = CGSize.zero
    /// Pages keep the width the computer gives them rather than this screen's.
    @AppStorage("browser.desktop") private var desktop = false
    @FocusState private var editing: Bool
    @Environment(\.palette) private var palette
    @Environment(\.scenePhase) private var phase

    private var thread: MobileThreadView? { model.view.thread }
    private var pages: [MobilePage] { thread?.dock?.pages ?? [] }
    private var page: MobilePage? { starting ? nil : pages.first { $0.id == chosen } ?? pages.last }

    /// How often a page is told of a finger still moving it.
    private static let scrollEvery: TimeInterval = 0.1

    private var title: String {
        guard let page else { return "Browser" }
        return page.title.isEmpty ? page.url.isEmpty ? "New Page" : Self.host(page.url) : page.title
    }

    static func host(_ url: String) -> String { URL(string: url)?.host()?.replacing(#/^www\./#, with: "") ?? url }

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .onGeometryChange(for: CGSize.self) { $0.size } action: { size in
                // The keyboard takes height only for a while, so the page keeps the size it had.
                if size.width != space.width || !(typing || editing) { space = size }
            }
            .background { KeyField(active: $typing, onText: type, onPaste: type, onKey: press).frame(width: 1, height: 1).opacity(0.02) }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                Group {
                    if typing { KeyBar(keys: KeyBar.Key.page, typing: $typing, enabled: model.live, onKey: bar) } else { controls }
                }
                .background(palette.sunken)
            }
            .screenBackground(palette)
            .notice(model)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .barSubtitle(subtitle)
            .toolbar {
                if #unavailable(iOS 26) { LegacyBarTitle(title: title, subtitle: subtitle) }
                ToolbarItem(placement: .topBarTrailing) { menu }
            }
            .task(id: "\(page?.id ?? "")|\(page?.url.isEmpty == false)|\(phase == .active)") {
                guard let page, !page.url.isEmpty, phase == .active else { return }
                watch = RemoteWatch()
                await watch.follow(model) { .page(tabId: page.id, seen: $0, fit: fit) }
            }
            .onAppear {
                chosen = page?.id
                typist.send = { text in touch { .insert(text: text) } }
                address = Self.host(page?.url ?? "")
                if page == nil { editing = true }
            }
            .onChange(of: watch.gone) { if watch.gone { load() } }
            .onChange(of: page?.url) { if !editing { address = Self.host(page?.url ?? "") } }
            .onChange(of: editing) {
                guard editing else { return address = Self.host(page?.url ?? "") }
                typing = false
                address = page?.url ?? ""
                if !address.isEmpty { selection = TextSelection(range: address.startIndex..<address.endIndex) }
            }
            .onChange(of: pages.map(\.id)) { _, ids in
                guard let before, let added = ids.first(where: { !before.contains($0) }) else { return }
                chosen = added
                starting = false
                self.before = nil
            }
    }

    /// The size to lay the page out at, or nil for the computer's own.
    private var fit: BrowserFit? {
        guard !desktop, space.width >= 200, space.height >= 200 else { return nil }
        return BrowserFit(width: Int(space.width), height: Int(space.height))
    }

    private var subtitle: String? {
        if model.state.connection != .live { return model.state.connection.label }
        guard let page, !page.url.isEmpty, !page.title.isEmpty else { return thread?.title }
        return Self.host(page.url)
    }

    @ViewBuilder private var content: some View {
        if let page, !page.url.isEmpty {
            if let error = page.error {
                note("Couldn't open the page", error, symbol: "exclamationmark.triangle") { model.send(.browserReload(taskId: thread?.id, tabId: page.id, byUser: true)) }
            } else if let picture = watch.picture {
                RemotePicture(picture: picture, label: "Page: \(title)", onTouch: touched)
            } else if let problem = watch.problem {
                note("Couldn't show the page", problem, symbol: "exclamationmark.triangle", retry: nil)
            } else {
                Spinner(size: 18)
            }
        } else {
            note("No Page Open", "Pages open in your computer's browser panel, signed in as you are there.", symbol: "globe", retry: nil)
        }
    }

    private func note(_ title: String, _ words: String, symbol: String, retry: (() -> Void)?) -> some View {
        ContentUnavailableView {
            Label(title, systemImage: symbol)
        } description: {
            Text(words)
        } actions: {
            if let retry { Button("Try Again", action: retry).foregroundStyle(palette.accent) }
        }
    }

    private var controls: some View {
        HStack(spacing: 0) {
            step("Back", "chevron.left", enabled: page?.canGoBack == true) { go(-1) }
            step("Forward", "chevron.right", enabled: page?.canGoForward == true) { go(1) }
            HStack(spacing: 0) {
                TextField("Web address", text: $address, selection: $selection.within(address))
                    .focused($editing)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.go)
                    .onSubmit(open)
                    .font(.subheadline)
                    .foregroundStyle(palette.ink)
                    .frame(minHeight: 44)
                    .padding(.leading, Space.m)
                if let page, !page.url.isEmpty, !editing {
                    Button { model.send(.browserReload(taskId: thread?.id, tabId: page.id, byUser: true)) } label: {
                        Group {
                            if page.loading { Spinner(size: 15) } else { Image(systemName: "arrow.clockwise").font(.footnote.weight(.semibold)) }
                        }
                        .foregroundStyle(palette.inkDim)
                        .frame(width: 44, height: 44)
                    }
                    .buttonStyle(.target)
                    .disabled(!model.live)
                    .accessibilityLabel(page.loading ? "Loading" : "Reload")
                }
            }
            .background(palette.raised, in: RoundedRectangle(cornerRadius: Radius.block, style: .continuous))
            .padding(.vertical, 6)
            step("Type Into Page", "keyboard", enabled: page?.url.isEmpty == false) { typing = true }
        }
        .padding(.horizontal, Space.xs)
    }

    private func step(_ label: String, _ symbol: String, enabled: Bool, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.body.weight(.medium))
                .foregroundStyle(enabled && model.live ? palette.ink : palette.quietSoft)
                .frame(width: 44, height: 48)
        }
        .buttonStyle(.target)
        .disabled(!enabled || !model.live)
        .accessibilityLabel(label)
    }

    private var menu: some View {
        Menu {
            if !pages.isEmpty {
                Picker("Page", selection: Binding(get: { page?.id ?? "" }, set: { chosen = $0; starting = false })) {
                    ForEach(pages) { item in
                        Text(item.title.isEmpty ? item.url.isEmpty ? "New Page" : Self.host(item.url) : item.title).tag(item.id)
                    }
                }
            }
            Section {
                Button { newPage() } label: { Label("New Page", systemImage: "plus") }
                Toggle(isOn: $desktop) { Label("Desktop Width", systemImage: "desktopcomputer") }
                if let page {
                    if let url = URL(string: page.url) { Link(destination: url) { Label("Open on This \(UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone")", systemImage: "safari") } }
                    Button(role: .destructive) { model.send(.browserCloseTab(taskId: thread?.id, tabId: page.id)) } label: { Label("Close Page", systemImage: "xmark") }.disabled(!model.live)
                }
            }
        } label: {
            Label("Pages", systemImage: "square.on.square")
        }
        .tint(palette.ink)
    }

    /// A page kept from before the computer's app last started is loaded only once someone looks at it.
    private func load() {
        guard let thread, let page, !page.url.isEmpty, loaded.insert(page.id).inserted else { return }
        model.send(.browserOpen(taskId: thread.id, url: page.url, tabId: page.id, byUser: true))
    }

    private func newPage() {
        starting = true
        address = ""
        editing = true
    }

    private func open() {
        let typed = address.trimmingCharacters(in: .whitespacesAndNewlines)
        editing = false
        guard let thread, !typed.isEmpty else { return }
        let page = page
        if page == nil { before = Set(pages.map(\.id)) }
        model.send(.browserOpen(taskId: thread.id, url: typed, tabId: page?.id, newTab: page == nil ? true : nil, byUser: true))
    }

    private func go(_ delta: Int) {
        if let page { model.send(.browserGo(taskId: thread?.id, tabId: page.id, delta: delta, byUser: true)) }
    }

    // MARK: Touches

    private func touch(_ gesture: () -> BrowserGesture) {
        guard let thread, let page, model.live else { return }
        model.send(.browserGesture(taskId: thread.id, tabId: page.id, gesture: gesture()))
        watch.touched()
    }

    private func touched(_ touch: RemoteTouch) {
        switch touch {
        case .tap(let at): self.touch { .tap(x: at.x, y: at.y) }
        case .drag(let from, let by):
            scrolled.width += by.width
            scrolled.height += by.height
            if Date().timeIntervalSince(scrolledAt) >= Self.scrollEvery { scroll(from) }
        case .dragged(let from, _, _, let speed):
            scrolled.width += speed.width * 0.18
            scrolled.height += speed.height * 0.18
            scroll(from)
        case .held: break
        }
    }

    private func scroll(_ from: CGPoint) {
        guard abs(scrolled.width) + abs(scrolled.height) > 0.001 else { return }
        touch { .scroll(x: from.x, y: from.y, byX: scrolled.width, byY: scrolled.height) }
        scrolled = .zero
        scrolledAt = Date()
    }

    private func type(_ text: String) { if model.live { typist.type(text) } }

    private func press(_ key: SpecialKey) {
        guard let name = key.browser else { return }
        typist.flush()
        touch { .key(key: name) }
    }

    private func bar(_ key: KeyBar.Key) {
        switch key {
        case .special(let special, _, _): press(special)
        case .text(let text): type(text)
        case .paste: if let text = UIPasteboard.general.string, !text.isEmpty { type(text) }
        case .control, .interrupt: break
        }
    }
}
