import SwiftUI

/// Where a window starts to warn, as the desktop's `NEAR_LIMIT_SHARE`.
let nearLimitShare = 80

/// How full the fullest plan window is, drawn inside the settings chip.
struct UsageRing: View {
    var share: Int
    var size: CGFloat = 14
    @Environment(\.palette) private var palette

    var body: some View {
        let line = size * 0.17
        ZStack {
            Circle().stroke(palette.lineStrong, lineWidth: line)
            Circle()
                .trim(from: 0, to: CGFloat(min(max(share, 0), 100)) / 100)
                .stroke(share >= nearLimitShare ? palette.accent : palette.inkDim, style: StrokeStyle(lineWidth: line, lineCap: .round))
                .rotationEffect(.degrees(-90))
        }
        .padding(line / 2)
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

struct UsageBar: View {
    var share: Int
    /// Whether a nearly full bar turns to the accent, as one that measures a limit does.
    var warns = true
    @Environment(\.palette) private var palette

    var body: some View {
        GeometryReader { box in
            Capsule().fill(palette.line)
                .overlay(alignment: .leading) {
                    Capsule()
                        .fill(warns && share >= nearLimitShare ? palette.accent : palette.inkDim)
                        .frame(width: box.size.width * CGFloat(min(max(share, 0), 100)) / 100)
                }
        }
        .frame(height: 5)
        .accessibilityHidden(true)
    }
}

extension MobileComposerUsage {
    /// The meter's parts as the desktop composer reads them.
    var summary: String {
        meter.isEmpty ? "\(share)% used" : meter.map { "\($0.span) \($0.share)%" }.joined(separator: " · ")
    }

    /// The gauge a menu row can show, since a menu draws only symbols.
    var symbol: String {
        switch share {
        case ..<34: "gauge.with.dots.needle.0percent"
        case ..<67: "gauge.with.dots.needle.33percent"
        case ..<100: "gauge.with.dots.needle.67percent"
        default: "gauge.with.dots.needle.100percent"
        }
    }
}

extension MobileUsage {
    /// Each engine's fullest window, for a line naming them all.
    var summary: String? {
        let parts = engines.compactMap { engine in engine.windows.compactMap(\.share).max().map { "\(engine.label) \($0)%" } }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// The line over the composer once a window its model spends runs low, until the user puts it away.
struct UsageWarningRow: View {
    var warning: MobileComposerUsage.Warning
    var onOpen: (() -> Void)?
    var onDismiss: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 6) {
            Button { onOpen?() } label: {
                HStack(spacing: 10) {
                    UsageBar(share: warning.share).frame(width: 36)
                    Text(warning.share >= 100 ? "Limit reached" : "\(warning.share)% used")
                        .fontWeight(.semibold)
                        .foregroundStyle(palette.accent)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(warning.window).foregroundStyle(palette.inkDim)
                        if let reset = Format.usageReset(warning.resetsAt, now: Date()) {
                            Text(reset).font(.caption).foregroundStyle(palette.muted)
                        }
                    }
                    .lineLimit(1)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.target)
            .disabled(onOpen == nil)
            .accessibilityElement(children: .combine)
            .accessibilityHint(onOpen == nil ? "" : "Opens usage")
            Spacer(minLength: 0)
            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.caption.weight(.bold))
                    .frame(width: 44, height: 32)
                    .minimumTapTarget()
            }
            .buttonStyle(.target)
            .foregroundStyle(palette.muted)
            .accessibilityLabel("Hide usage warning until reset")
        }
        .font(.footnote)
        .padding(.leading, 16)
        .padding(.bottom, 4)
    }
}

/// Every engine's plan limits on the computer, with the windows the open thread spends marked.
struct UsageSheet: View {
    var model: PhoneModel
    /// The windows the open thread's model spends; empty when opened from outside a thread.
    var spends: Set<String> = []
    /// The open thread, whose context window leads the list.
    var thread: MobileThreadView?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        SheetFrame(title: "Usage") {
            UsageList(computer: model.connection, spends: spends, thread: thread)
        } actions: {
            SheetClose { dismiss() }
        }
        .presentationDetents([.medium, .large])
    }
}

/// Each engine's plan windows as list sections, refreshed on pull.
struct UsageList: View {
    var computer: PhoneConnection
    var spends: Set<String> = []
    var thread: MobileThreadView?
    @Environment(\.palette) private var palette

    var body: some View {
        let engines = computer.view.usage?.engines ?? []
        List {
            if let thread, let context = thread.context {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(alignment: .firstTextBaseline) {
                            Text("Context window").foregroundStyle(palette.ink)
                            Spacer(minLength: 8)
                            Text("\(context.share)%")
                                .font(.subheadline.weight(.semibold).monospacedDigit())
                                .foregroundStyle(context.share >= nearLimitShare ? palette.accent : palette.inkDim)
                        }
                        UsageBar(share: context.share)
                        Text("\(Format.tokens(context.tokens)) of \(Format.tokens(context.limit)) tokens").font(.caption).foregroundStyle(palette.muted)
                    }
                    .padding(.vertical, 4)
                    .accessibilityElement(children: .combine)
                    .sheetRow()
                    if thread.offers?.compact == true {
                        Button("Compact Now") { computer.send(.compact(thread.id)) }.foregroundStyle(palette.accent).sheetRow()
                    }
                } header: {
                    SectionLabel("This thread")
                }
            }
            if engines.isEmpty {
                Text(computer.live ? "No plan limits reported yet." : "Connect to the computer to see its limits.")
                    .foregroundStyle(palette.muted)
                    .listRowBackground(Color.clear)
            }
            ForEach(engines) { engine in
                Section {
                    if let message = engine.message {
                        Text(message).foregroundStyle(palette.muted).sheetRow()
                    }
                    ForEach(engine.windows) { window in
                        row(window, spent: spends.contains(window.id)).sheetRow()
                    }
                } header: {
                    HStack {
                        SectionLabel(engine.label)
                        Spacer()
                        if let plan = engine.plan { Text(plan).font(.footnote).foregroundStyle(palette.muted).textCase(nil) }
                    }
                }
            }
        }
        .refreshable { computer.readUsage(within: 0) }
        .onAppear { computer.readUsage(within: 60) }
    }

    private func row(_ window: MobileUsageWindow, spent: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(window.label).foregroundStyle(palette.ink)
                if spent {
                    Text("This thread")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(palette.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(palette.active, in: Capsule())
                }
                Spacer(minLength: 8)
                Text(window.share.map { "\($0)%" } ?? "Not reported")
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .foregroundStyle((window.share ?? 0) >= nearLimitShare ? palette.accent : palette.inkDim)
            }
            if let share = window.share { UsageBar(share: share) }
            if let reset = Format.usageReset(window.resetsAt, now: Date()) {
                Text(reset).font(.caption).foregroundStyle(palette.muted)
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}
