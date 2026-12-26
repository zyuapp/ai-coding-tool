import SwiftUI

/// What the desktop's dock holds beside the conversation, each a tap away.
struct PanelMenu: View {
    var model: PhoneModel
    var thread: MobileThreadView
    var onAutomation: () -> Void
    var onBackground: () -> Void
    @Environment(\.palette) private var palette

    static func offered(_ thread: MobileThreadView) -> Bool {
        thread.reviewable || thread.background?.isEmpty == false || thread.offers != nil || thread.dock != nil
    }

    var body: some View {
        Menu {
            Section {
                if thread.reviewable {
                    Button { model.enter(.changes) } label: {
                        Label("Changes", systemImage: "plusminus")
                        Text(Format.changesLabel(thread.changes) ?? "No changes")
                    }
                }
                if let dock = thread.dock { screens(dock) }
            }
            if let chats = thread.dock?.chats, thread.beside == nil { sideChats(chats) }
            Section {
                if thread.offers != nil {
                    Button(action: onAutomation) {
                        Label("Automation", systemImage: "alarm")
                        if let automation = thread.automation { Text(automation.paused ? "Paused" : Schedule(automation.schedule).words) }
                    }
                }
                if let background = thread.background, !background.isEmpty {
                    let live = BackgroundWork.summary(background)
                    Button(action: onBackground) {
                        Label("Background Work", systemImage: "square.stack.3d.up")
                        Text(live.isEmpty ? "Nothing running" : live)
                    }
                }
            }
        } label: {
            Label("Panels", systemImage: "sidebar.right")
        }
        .tint(palette.ink)
    }

    @ViewBuilder private func screens(_ dock: MobileDock) -> some View {
        Button { model.enter(.terminal) } label: {
            Label("Terminal", systemImage: "terminal")
            if let last = dock.terminals.last { Text(dock.terminals.count > 1 ? "\(dock.terminals.count) open" : last.name) }
        }
        if let pages = dock.pages {
            Button { model.enter(.browser) } label: {
                Label("Browser", systemImage: "globe")
                if let last = pages.last { Text(pages.count > 1 ? "\(pages.count) pages" : last.title.isEmpty ? BrowserScreen.host(last.url) : last.title) }
            }
            Button { model.enter(.simulator) } label: {
                Label("Simulator", systemImage: "iphone.gen3")
                if let device = dock.simulator { Text(device.name) }
            }
        }
    }

    @ViewBuilder private func sideChats(_ chats: [MobileSideChat]) -> some View {
        Section {
            if chats.isEmpty {
                Button { model.startSideChat() } label: { Label("New Side Chat", systemImage: "bubble.left.and.bubble.right") }
            } else {
                Menu {
                    ForEach(chats) { chat in
                        Button { model.openThread(chat.id, title: chat.title, project: thread.projectName) } label: {
                            Text(chat.title)
                            if chat.running { Text("Working") }
                        }
                    }
                    Divider()
                    Button { model.startSideChat() } label: { Label("New Side Chat", systemImage: "plus") }
                } label: {
                    Label("Side Chats", systemImage: "bubble.left.and.bubble.right")
                    Text("\(chats.count) open")
                }
            }
        }
        .disabled(!model.live)
    }
}

/// Over a side chat, the thread it was forked beside and the way back to it.
struct BesideStrip: View {
    var title: String
    var onBack: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: onBack) {
            HStack(spacing: Space.s) {
                Image(systemName: "arrow.uturn.backward").font(.footnote.weight(.semibold)).foregroundStyle(palette.accent)
                Text("Temporary · forked from \(Text(title).fontWeight(.semibold).foregroundStyle(palette.ink))").lineLimit(1)
                Spacer(minLength: 0)
            }
            .font(.subheadline)
            .foregroundStyle(palette.muted)
            .frame(minHeight: 24)
            .strip()
        }
        .buttonStyle(.press)
        .padding(.horizontal, Space.card)
        .padding(.vertical, Space.xs)
        .accessibilityLabel("Temporary, forked from \(title). Back to it")
    }
}
