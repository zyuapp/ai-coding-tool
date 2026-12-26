import SwiftUI
import UIKit

/// Keeps a picture of something on the computer up to date for as long as it is watched.
@MainActor
@Observable
final class RemoteWatch {
    private(set) var picture: UIImage?
    private(set) var problem: String?
    /// Whether the computer no longer has what is watched.
    private(set) var gone = false
    /// Bumped by each touch, which is when the picture is about to change.
    @ObservationIgnored private var touches = 0

    /// How long to wait between pictures, longer the longer nothing has changed.
    private static let pauses: [Duration] = [.milliseconds(120), .milliseconds(250), .milliseconds(500), .milliseconds(1_000), .milliseconds(1_500)]

    func touched() { touches += 1 }

    func follow(_ model: PhoneModel, _ query: @escaping (String?) -> MobileQuery) async {
        var seen: String?
        var still = 0
        while !Task.isCancelled {
            guard model.live else {
                try? await Task.sleep(for: .milliseconds(200))
                continue
            }
            let touched = touches
            do {
                let shot = try await model.connection.query(query(seen)).decode(MobileShot?.self)
                if Task.isCancelled { return }
                gone = shot == nil
                problem = nil
                if let shot, let data = shot.data, let drawn = await Self.drawn(data) {
                    picture = drawn
                    seen = shot.id
                    still = 0
                } else {
                    still += 1
                }
            } catch {
                if Task.isCancelled { return }
                problem = model.live ? error.localizedDescription : nil
                still = Self.pauses.count
            }
            if touches != touched { still = 0 }
            let until = ContinuousClock.now + Self.pauses[min(still, Self.pauses.count - 1)]
            while ContinuousClock.now < until, touches == touched || still == 0, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(40)) }
        }
    }

    private static func drawn(_ data: String) async -> UIImage? {
        await Task.detached(priority: .userInitiated) { Data(base64Encoded: data).flatMap(UIImage.init(data:))?.preparingForDisplay() }.value
    }
}

/// What a finger does to the picture. Points are fractions of it from its top left.
enum RemoteTouch: Equatable {
    case tap(CGPoint)
    /// A finger on the move, and how far it has come since the last one of these.
    case drag(from: CGPoint, by: CGSize)
    /// A drag let go of: where it started and ended, how long it took, and how fast it was still going, in pictures a second.
    case dragged(from: CGPoint, to: CGPoint, seconds: Double, speed: CGSize)
    /// A finger held still before it moves, as to pick something up.
    case held(UIGestureRecognizer.State, CGPoint)
}

/// A picture that takes touches for what it shows. One finger acts on it; two pinch it larger and move it about.
struct RemotePicture: UIViewRepresentable {
    var picture: UIImage
    var label: String
    var corner: CGFloat = 0
    var onTouch: (RemoteTouch) -> Void
    @Environment(\.palette) private var palette

    func makeUIView(context: Context) -> RemotePictureView { RemotePictureView() }

    func updateUIView(_ view: RemotePictureView, context: Context) {
        view.onTouch = onTouch
        view.show(picture, corner: corner, mark: UIColor(palette.accent))
        view.accessibilityLabel = label
    }
}

final class RemotePictureView: UIScrollView, UIScrollViewDelegate, UIGestureRecognizerDelegate {
    var onTouch: (RemoteTouch) -> Void = { _ in }
    private let picture = UIImageView()
    private var mark = UIColor.white
    private var corner: CGFloat = 0
    private var laidOut = CGSize.zero
    private var start = CGPoint.zero
    private var last = CGPoint.zero
    private var began = Date()

    override init(frame: CGRect) {
        super.init(frame: frame)
        delegate = self
        minimumZoomScale = 1
        maximumZoomScale = 5
        contentInsetAdjustmentBehavior = .never
        showsVerticalScrollIndicator = false
        showsHorizontalScrollIndicator = false
        backgroundColor = .clear
        panGestureRecognizer.minimumNumberOfTouches = 2
        picture.contentMode = .scaleToFill
        picture.clipsToBounds = true
        picture.layer.cornerCurve = .continuous
        picture.isUserInteractionEnabled = true
        addSubview(picture)
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped(_:)))
        let hold = UILongPressGestureRecognizer(target: self, action: #selector(held(_:)))
        let drag = UIPanGestureRecognizer(target: self, action: #selector(dragged(_:)))
        drag.maximumNumberOfTouches = 1
        drag.require(toFail: hold)
        hold.minimumPressDuration = 0.4
        for gesture in [tap, hold, drag] { picture.addGestureRecognizer(gesture) }
        isAccessibilityElement = true
        accessibilityTraits = [.image, .allowsDirectInteraction]
    }

    required init?(coder: NSCoder) { nil }

    func show(_ image: UIImage, corner: CGFloat, mark: UIColor) {
        self.mark = mark
        self.corner = corner
        let reshaped = picture.image?.size != image.size
        if picture.image !== image { picture.image = image }
        if reshaped {
            laidOut = .zero
            setNeedsLayout()
        }
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { picture }
    func scrollViewDidZoom(_ scrollView: UIScrollView) { centre() }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let image = picture.image, bounds.width > 0, bounds.height > 0, laidOut != bounds.size else { return }
        laidOut = bounds.size
        zoomScale = 1
        let fit = min(bounds.width / image.size.width, bounds.height / image.size.height)
        picture.frame = CGRect(origin: .zero, size: CGSize(width: image.size.width * fit, height: image.size.height * fit))
        picture.layer.cornerRadius = corner * min(picture.frame.width, picture.frame.height)
        contentSize = picture.frame.size
        centre()
    }

    private func centre() {
        contentInset = UIEdgeInsets(top: max(0, (bounds.height - contentSize.height) / 2), left: max(0, (bounds.width - contentSize.width) / 2), bottom: 0, right: 0)
    }

    private func fraction(_ point: CGPoint) -> CGPoint {
        CGPoint(x: min(1, max(0, point.x / picture.bounds.width)), y: min(1, max(0, point.y / picture.bounds.height)))
    }

    @objc private func tapped(_ tap: UITapGestureRecognizer) {
        let at = tap.location(in: picture)
        ripple(at)
        onTouch(.tap(fraction(at)))
    }

    @objc private func held(_ hold: UILongPressGestureRecognizer) {
        let at = hold.location(in: picture)
        if hold.state == .began {
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            ripple(at)
        }
        onTouch(.held(hold.state, fraction(at)))
    }

    @objc private func dragged(_ drag: UIPanGestureRecognizer) {
        let at = drag.location(in: picture), moved = drag.translation(in: picture)
        if drag.state == .began {
            start = CGPoint(x: at.x - moved.x, y: at.y - moved.y)
            last = start
            began = Date()
        }
        let size = picture.bounds.size
        if drag.state == .changed {
            onTouch(.drag(from: fraction(start), by: CGSize(width: (at.x - last.x) / size.width, height: (at.y - last.y) / size.height)))
            last = at
        }
        guard drag.state == .ended else { return }
        let speed = drag.velocity(in: picture)
        onTouch(.dragged(from: fraction(start), to: fraction(at), seconds: Date().timeIntervalSince(began), speed: CGSize(width: speed.x / size.width, height: speed.y / size.height)))
    }

    /// Shows where a touch landed, since the picture takes a moment to answer it.
    private func ripple(_ at: CGPoint) {
        let size = 34 / zoomScale
        let ring = UIView(frame: CGRect(x: at.x - size / 2, y: at.y - size / 2, width: size, height: size))
        ring.backgroundColor = mark.withAlphaComponent(0.4)
        ring.layer.cornerRadius = size / 2
        ring.isUserInteractionEnabled = false
        picture.addSubview(ring)
        ring.transform = CGAffineTransform(scaleX: 0.4, y: 0.4)
        UIView.animate(withDuration: 0.45, delay: 0, options: .curveEaseOut) {
            ring.transform = .identity
            ring.alpha = 0
        } completion: { _ in ring.removeFromSuperview() }
    }
}
