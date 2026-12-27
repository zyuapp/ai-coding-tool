import SwiftUI

/// Home above every list, whatever the lists are narrowed to: what needs the user, else how its threads stand.
struct HomeRow: View {
    var home: MobileHome
    var onOpen: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: Space.m) {
                GlyphDisc(symbol: "target", size: 36)
                VStack(alignment: .leading, spacing: 1) {
                    Text(MobileHome.title).font(.body.weight(.semibold)).foregroundStyle(palette.ink)
                    Text(home.line)
                        .font(.subheadline)
                        .foregroundStyle(home.asking ? palette.accent : palette.muted)
                        .lineLimit(1)
                        .contentTransition(.numericText())
                }
                Spacer(minLength: Space.s)
                mark
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(palette.quiet).accessibilityHidden(true)
            }
            .strip()
        }
        .buttonStyle(.press)
        .animation(.glide, value: home)
        .listRowInsets(EdgeInsets(top: Space.xs, leading: Space.card, bottom: Space.xs, trailing: Space.card))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
    }

    @ViewBuilder private var mark: some View {
        if home.asking {
            StatusDot(kind: .needsYou).accessibilityHidden(true)
        } else if home.working || home.running > 0 {
            RunningMark()
        } else if home.unread {
            StatusDot(kind: .unread).accessibilityLabel("New reply")
        }
    }
}

/// Home before anything has been said: what it is for, or, just after a fresh start, what became of the last conversation.
struct HomeWelcome: View {
    var home: MobileHome
    var onUndo: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Space.s) {
                Text("What do you want done?")
                    .font(.title.weight(.semibold))
                    .tracking(-0.4)
                    .foregroundStyle(palette.ink)
                Text(home.undoable ? home.forgotten : "Ask for anything, in any project, on any of your computers. Home starts the threads for you.")
                    .font(.body)
                    .foregroundStyle(palette.muted)
                if home.undoable {
                    UndoFresh(action: onUndo).padding(.top, Space.xs)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, Space.page)
            .padding(.vertical, Space.l)
        }
        .scrollBounceBehavior(.basedOnSize)
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
    }
}

/// Offered above a conversation that began with news of its threads, while the one before it can still come back.
struct FreshStrip: View {
    var onUndo: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: Space.s) {
            Text("Started fresh").font(.subheadline).foregroundStyle(palette.muted)
            Spacer(minLength: 0)
            UndoFresh(action: onUndo)
        }
        .padding(.leading, Space.page)
        .padding(.trailing, Space.card)
    }
}

private struct UndoFresh: View {
    var action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: action) {
            Label("Undo", systemImage: "arrow.uturn.backward")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.ink)
                .padding(.horizontal, Space.l)
                .frame(minHeight: 36)
                .background(palette.raised, in: Capsule())
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.press)
        .accessibilityHint("Brings back the last conversation")
    }
}

/// Threads Home started together, where they began in its conversation. Each row opens its thread.
struct HomeThreads: View {
    var members: [MobileMember]
    var model: PhoneModel
    @Environment(\.palette) private var palette

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Radius.bubble, style: .continuous)
        VStack(spacing: 0) {
            ForEach(members) { member in
                row(member)
                if member.id != members.last?.id { palette.lineSoft.frame(height: 1).padding(.leading, 44) }
            }
        }
        .background(palette.surface, in: shape)
        .overlay(shape.strokeBorder(palette.lineSoft))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(members.count == 1 ? "Thread started here" : "Threads started here")
    }

    private func row(_ member: MobileMember) -> some View {
        Button {
            let entry = model.view.groups.lazy.flatMap(\.threads).first { $0.id == member.id }
            model.openThread(member.id, title: member.title, project: entry?.projectName ?? member.computer)
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: Space.m) {
                MemberMark(member: member).frame(width: 20)
                VStack(alignment: .leading, spacing: 2) {
                    Text(member.title).font(.body.weight(.medium)).foregroundStyle(palette.ink).lineLimit(1)
                    Text(member.said).font(.footnote).foregroundStyle(member.tone(palette)).lineLimit(2)
                    if let computer = member.computer ?? model.state.computerName {
                        Label(computer, systemImage: "desktopcomputer").font(.caption).foregroundStyle(palette.quiet).lineLimit(1)
                    }
                }
                Spacer(minLength: Space.s)
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(palette.quiet).accessibilityHidden(true)
            }
            .multilineTextAlignment(.leading)
            .padding(.horizontal, Space.m)
            .padding(.vertical, 10)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.press)
        .disabled(!member.openable)
        .accessibilityHint(member.openable ? "Opens it" : "\(member.computer ?? "Its computer") is offline")
    }
}
