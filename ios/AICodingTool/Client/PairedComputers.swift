import Foundation
import Observation

/// Every computer this phone is paired with, each on a line of its own, and the one whose thread is on screen.
@MainActor
@Observable
final class PairedComputers {
    /// In the order they were paired.
    private(set) var lines: [PhoneConnection]
    /// The computer being paired with, until it takes the phone in.
    private(set) var pairing: PhoneConnection?
    /// The computer whose thread or draft the phone has open, or a line to nowhere while none is paired.
    private(set) var active: PhoneConnection
    /// Why a computer was let go of without the user asking, until they put it away.
    private(set) var lost: String?
    /// The computer whose Home the list shows, picked in the Computers sheet.
    var homeOrigin: URL? {
        didSet { storage.homeComputer = homeOrigin }
    }

    /// Hears that another computer took the place of the one on screen, whatever the phone had open there.
    @ObservationIgnored var onActiveReplaced: (() -> Void)?
    @ObservationIgnored private let storage: PhoneStorage
    /// Where this phone takes notices, which every computer it pairs with is told.
    @ObservationIgnored private var push: PhonePush?

    init(storage: PhoneStorage = PhoneStorage()) {
        self.storage = storage
        let lines = storage.readComputers().map { PhoneConnection(computer: $0, storage: storage) }
        self.lines = lines
        homeOrigin = storage.homeComputer
        active = lines.first { $0.origin == storage.origin } ?? lines.first ?? PhoneConnection(unpaired: storage.origin, storage: storage)
        for line in lines { line.onPairing = { [weak self] in self?.paired($0, $1) } }
        active.onScreen = true
    }

    /// What every computer brings to the thread list.
    var threads: [ComputerThreads] { lines.map(\.threads) }
    var several: Bool { lines.count > 1 }
    /// Any computer's line is up.
    var live: Bool { lines.contains { $0.threads.reach == .live } }
    var home: PhoneConnection? { homeOrigin.flatMap(line) }
    /// The computer whose theme the phone wears: the one Home is on, else the first paired, so it holds still as threads open.
    var dresser: PhoneConnection { home ?? lines.first ?? active }

    func line(_ origin: URL) -> PhoneConnection? { lines.first { $0.origin == origin } }

    /// Whether another computer goes by the same name, when only its address tells them apart.
    func twin(_ line: PhoneConnection) -> Bool { lines.contains { $0 !== line && $0.name == line.name } }

    /// Puts a computer's thread or draft on screen.
    func activate(_ line: PhoneConnection) {
        guard line !== active else { return }
        active.onScreen = false
        active = line
        line.onScreen = true
        storage.origin = line.origin
    }

    /// Pairs with the computer a QR code's link names, alongside any already paired.
    func pair(with link: PairingLink) {
        pairing?.close()
        lost = nil
        storage.origin = link.origin
        let line = PhoneConnection(pairing: link, storage: storage)
        line.onPairing = { [weak self] in self?.paired($0, $1) }
        pairing = line
    }

    func cancelPairing() {
        pairing?.close()
        pairing = nil
    }

    /// Unpairs from a computer on this phone. Its own list keeps the phone until it is revoked there.
    func forget(_ line: PhoneConnection) {
        line.close(forgetting: true)
        lines.removeAll { $0 === line }
        if let origin = line.origin {
            storage.forgetComputer(origin)
            if homeOrigin == origin { homeOrigin = nil }
        }
        write()
        guard line === active else { return }
        activate(lines.first ?? PhoneConnection(unpaired: storage.origin, storage: storage))
        onActiveReplaced?()
    }

    func setPush(_ push: PhonePush?) {
        self.push = push
        for line in lines { line.setPush(push) }
    }

    func dismissLost() { lost = nil }

    func becameActive() {
        for line in lines { line.becameActive() }
        pairing?.becameActive()
    }

    func resignedActive() {
        for line in lines { line.resignedActive() }
    }

    private func paired(_ line: PhoneConnection, _ computer: PairedComputer?) {
        guard computer != nil else {
            guard line !== pairing else { return }
            lost = "\(line.name) no longer knows this phone. Pair with it again to see its threads."
            return forget(line)
        }
        if line === pairing {
            pairing = nil
            let old = lines.firstIndex { $0.origin == line.origin }
            let replaced = old.map { lines[$0] }
            replaced?.close()
            if let origin = line.origin { storage.writeOutbox([], for: origin) }
            if let old { lines[old] = line } else { lines.append(line) }
            line.setPush(push)
            if active.computer == nil || active === replaced {
                activate(line)
                onActiveReplaced?()
            }
        }
        write()
    }

    private func write() { storage.writeComputers(lines.compactMap(\.computer)) }
}
