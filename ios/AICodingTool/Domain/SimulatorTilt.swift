import Foundation

/// How a simulated device is held, as the computer names it. Its picture always comes upright for a
/// device held in portrait, so the phone turns the picture and lands touches back on it.
enum SimulatorTilt: String {
    case portrait
    case landscapeRight = "landscape-right"
    case upsideDown = "portrait-upside-down"
    case landscapeLeft = "landscape-left"

    /// Clockwise quarter turns that bring the portrait picture upright.
    var turns: Int {
        switch self {
        case .portrait: 0
        case .landscapeRight: 1
        case .upsideDown: 2
        case .landscapeLeft: 3
        }
    }

    /// The way it is held after a quarter turn clockwise.
    var next: SimulatorTilt {
        switch self {
        case .portrait: .landscapeRight
        case .landscapeRight: .upsideDown
        case .upsideDown: .landscapeLeft
        case .landscapeLeft: .portrait
        }
    }

    /// Where a point on the turned picture lands on the device's portrait screen, both as fractions from the top left.
    func untilted(_ x: Double, _ y: Double) -> (x: Double, y: Double) {
        switch self {
        case .portrait: (x, y)
        case .landscapeRight: (y, 1 - x)
        case .upsideDown: (1 - x, 1 - y)
        case .landscapeLeft: (1 - y, x)
        }
    }

    /// The corner radius of a screen this shape, as a share of its shorter side: a tablet's is tight, and a phone with a Home button has none.
    static func corner(of size: CGSize) -> CGFloat {
        let ratio = max(size.width, size.height) / max(1, min(size.width, size.height))
        return ratio < 1.6 ? 0.024 : ratio < 1.8 ? 0 : 0.137
    }
}
