import SwiftUI

@main
struct AICodingToolApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @State private var model = PhoneModel(computers: PairedComputers())
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView(model: model)
                .onOpenURL { url in
                    if let link = PairingLink(url.absoluteString) { model.computers.pair(with: link) }
                }
                .onAppear { PushNotifications.shared.attach(model) }
                .typesPlainly()
                .onChange(of: model.computers.live) { _, live in
                    if live { PushNotifications.shared.refresh(ask: true) }
                }
                .onChange(of: model.current) { _, current in
                    PushNotifications.shared.cleared(deviceId: model.state.credential?.deviceId, taskId: current)
                }
                .task {
                    // `npm run start:ios` hands the simulator a pairing link here; a phone already paired with that computer has no use for it.
                    guard let raw = ProcessInfo.processInfo.environment["AIC_PAIR_LINK"], let link = PairingLink(raw) else { return }
                    if model.computers.line(link.origin) == nil { model.computers.pair(with: link) }
                }
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active:
                model.computers.becameActive()
                PushNotifications.shared.refresh(ask: false)
            case .background: model.computers.resignedActive()
            default: break
            }
        }
    }
}
