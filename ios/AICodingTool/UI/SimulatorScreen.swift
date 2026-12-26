import SwiftUI

/// The simulated device the thread's panel shows on the computer, watched and touched from here.
struct SimulatorScreen: View {
    var model: PhoneModel
    @State private var choosing = false
    @State private var typing = false
    @State private var typist = Typist(limit: 1_000)
    @State private var watch = RemoteWatch()
    @State private var heldAt = Date.distantPast
    @Environment(\.palette) private var palette
    @Environment(\.scenePhase) private var phase

    private var thread: MobileThreadView? { model.view.thread }
    private var device: MobileSimulator? { thread?.dock?.simulator }
    private var tilt: SimulatorTilt { device.flatMap { SimulatorTilt(rawValue: $0.orientation) } ?? .portrait }
    private var usable: Bool { model.live && device?.ready == true }

    private static let moveEvery: TimeInterval = 0.05

    private var subtitle: String? { model.state.connection != .live ? model.state.connection.label : thread?.title }

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background { KeyField(active: $typing, onText: { if usable { typist.type($0) } }, onPaste: { if usable { typist.type($0) } }, onKey: press).frame(width: 1, height: 1).opacity(0.02) }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if device != nil { controls.background(palette.sunken) }
            }
            .screenBackground(palette)
            .notice(model)
            .navigationTitle(device?.name ?? "Simulator")
            .navigationBarTitleDisplayMode(.inline)
            .barSubtitle(subtitle)
            .toolbar {
                if #unavailable(iOS 26) { LegacyBarTitle(title: device?.name ?? "Simulator", subtitle: subtitle) }
                if device != nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { choosing = true } label: { Label("Choose Device", systemImage: "iphone.gen3") }.tint(palette.ink)
                    }
                }
            }
            .sheet(isPresented: $choosing) {
                SheetFrame(title: "Device") {
                    SimulatorList(model: model, chosen: device?.udid) { choose($0) }
                } actions: { SheetClose { choosing = false } }
                    .presentationDetents([.medium, .large])
            }
            .task(id: "\(device?.udid ?? "")|\(device?.ready == true)|\(phase == .active)") {
                guard let device, device.ready, phase == .active else { return }
                watch = RemoteWatch()
                await watch.follow(model) { .simulator(udid: device.udid, seen: $0) }
            }
            .onAppear { typist.send = { send(.type(text: $0)) } }
    }

    @ViewBuilder private var content: some View {
        if let device {
            if let error = device.error {
                note("\(device.name) couldn't start", error, retry: { choose(device.udid) })
            } else if !device.ready {
                VStack(spacing: Space.m) {
                    Spinner(size: 20)
                    Text("Starting \(device.name)").font(.subheadline).foregroundStyle(palette.muted)
                }
            } else if let picture = watch.picture?.turned(tilt.turns) {
                RemotePicture(picture: picture, label: "\(device.name) screen", corner: SimulatorTilt.corner(of: picture.size), onTouch: touched)
                    .padding(Space.m)
            } else if let problem = watch.problem {
                note("Couldn't show \(device.name)", problem, retry: nil)
            } else {
                Spinner(size: 20)
            }
        } else {
            SimulatorList(model: model, chosen: nil) { choose($0) }
        }
    }

    private func note(_ title: String, _ words: String, retry: (() -> Void)?) -> some View {
        ContentUnavailableView {
            Label(title, systemImage: "exclamationmark.triangle")
        } description: {
            Text(words)
        } actions: {
            if let retry { Button("Try Again", action: retry).foregroundStyle(palette.accent) }
        }
    }

    private var controls: some View {
        HStack(spacing: 0) {
            control("Home", "house") { send(.button(button: "home")) }
            control("Lock", "lock") { send(.button(button: "lock")) }
            control("Rotate", "rotate.right") { send(.rotate(orientation: tilt.next.rawValue)) }
            control(typing ? "Hide Keyboard" : "Type", typing ? "keyboard.chevron.compact.down" : "keyboard") { typing.toggle() }
        }
        .padding(.horizontal, Space.m)
    }

    private func control(_ label: String, _ symbol: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.title3).foregroundStyle(usable ? palette.ink : palette.quietSoft).frame(minWidth: 44, maxWidth: .infinity, minHeight: 50)
        }
        .buttonStyle(.target)
        .disabled(!usable)
        .accessibilityLabel(label)
    }

    private func choose(_ udid: String) {
        choosing = false
        if let thread { model.send(.simulatorOpen(taskId: thread.id, device: udid, byUser: true)) }
    }

    // MARK: Touches

    private func send(_ input: SimulatorInput) {
        guard let thread, let device, usable else { return }
        model.send(.simulatorInput(taskId: thread.id, udid: device.udid, input: input, byUser: true))
        watch.touched()
    }

    private func touched(_ touch: RemoteTouch) {
        switch touch {
        case .tap(let at):
            let at = tilt.untilted(at.x, at.y)
            send(.tap(x: at.x, y: at.y))
        case .drag: break
        case .dragged(let from, let to, let seconds, _):
            let from = tilt.untilted(from.x, from.y), to = tilt.untilted(to.x, to.y)
            send(.swipe(x: from.x, y: from.y, toX: to.x, toY: to.y, durationMs: min(2_000, max(80, seconds * 1_000))))
        case .held(let state, let at):
            let at = tilt.untilted(at.x, at.y)
            switch state {
            case .began: send(.touch(phase: "down", x: at.x, y: at.y, x2: nil, y2: nil))
            case .changed:
                guard Date().timeIntervalSince(heldAt) >= Self.moveEvery else { return }
                heldAt = Date()
                send(.touch(phase: "move", x: at.x, y: at.y, x2: nil, y2: nil))
            default: send(.touch(phase: "up", x: at.x, y: at.y, x2: nil, y2: nil))
            }
        }
    }

    private func press(_ key: SpecialKey) {
        guard let usage = key.usage, usable else { return }
        typist.flush()
        send(.key(usage: usage, down: true))
        send(.key(usage: usage, down: false))
    }
}

private extension UIImage {
    /// The same picture shown so many clockwise quarter turns on.
    func turned(_ turns: Int) -> UIImage {
        guard turns != 0, let cgImage else { return self }
        return UIImage(cgImage: cgImage, scale: scale, orientation: [.up, .right, .down, .left][turns])
    }
}

/// The devices the computer has, the ones already running first.
private struct SimulatorList: View {
    var model: PhoneModel
    var chosen: String?
    var onChoose: (String) -> Void
    @State private var found: MobileSimulators?
    @State private var problem: String?
    @State private var attempt = 0
    @State private var filter = ""
    @Environment(\.palette) private var palette

    var body: some View {
        Group {
            if let found, found.refusal == nil, !found.devices.isEmpty {
                List {
                    ForEach(groups(found.devices), id: \.label) { group in
                        Section {
                            ForEach(group.devices, id: \.udid) { device in
                                OptionRow(label: device.name, detail: group.running ? device.runtime : nil, selected: device.udid == chosen, disabled: !model.live) { onChoose(device.udid) }
                            }
                        } header: { SectionLabel(group.label) }
                    }
                }
                .scrollContentBackground(.hidden)
                .searchable(text: $filter, placement: .navigationBarDrawer(displayMode: .always), prompt: "Find a device")
            } else if let words = found.map({ $0.refusal ?? "Add an iOS simulator in Xcode on your computer." }) ?? problem {
                ContentUnavailableView {
                    Label(found?.refusal != nil ? "Simulator Unavailable" : found != nil ? "No Simulators" : "Couldn't Read the Simulators", systemImage: "iphone.slash")
                } description: {
                    Text(words)
                } actions: {
                    Button("Try Again") { attempt += 1 }.foregroundStyle(palette.accent)
                }
            } else {
                Spinner(size: 18).frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: "\(attempt)|\(model.live)") {
            guard model.live else { return }
            problem = nil
            do {
                found = try await model.connection.query(.simulators).decode(MobileSimulators.self)
            } catch is CancellationError {
            } catch {
                problem = error.localizedDescription
            }
        }
    }

    private struct DeviceGroup { var label: String; var running: Bool; var devices: [MobileDevice] }

    private func groups(_ devices: [MobileDevice]) -> [DeviceGroup] {
        let words = filter.trimmingCharacters(in: .whitespaces)
        let shown = words.isEmpty ? devices : devices.filter { "\($0.name) \($0.runtime)".localizedCaseInsensitiveContains(words) }
        let running = shown.filter(\.running)
        var groups = running.isEmpty ? [] : [DeviceGroup(label: "Running", running: true, devices: running)]
        for device in shown where !device.running {
            if let index = groups.firstIndex(where: { !$0.running && $0.label == device.runtime }) { groups[index].devices.append(device) } else { groups.append(DeviceGroup(label: device.runtime, running: false, devices: [device])) }
        }
        return groups
    }
}
