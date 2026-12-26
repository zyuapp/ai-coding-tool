import SwiftUI
import UIKit

/// A terminal's lines on their grid. It draws only what is on screen, so a long history costs no more than a short one.
struct TerminalCanvas: UIViewRepresentable {
    var held: TerminalLines
    var fontSize: CGFloat
    /// Whether the keyboard types here, which fills the cursor in.
    var focused: Bool
    /// Bumped to bring the last line back into view, as typing does.
    var followed: Int
    var onFit: (Int, Int) -> Void
    var onTap: () -> Void
    var onHold: () -> Void
    /// Lines a finger moved a full-screen program by, down being positive.
    var onScroll: (Int) -> Void
    var onZoom: (CGFloat) -> Void
    @Environment(\.palette) private var palette

    func makeUIView(context: Context) -> TerminalView { TerminalView() }

    func updateUIView(_ view: TerminalView, context: Context) {
        view.onFit = onFit
        view.onTap = onTap
        view.onHold = onHold
        view.onScroll = onScroll
        view.onZoom = onZoom
        view.show(held, palette: palette, fontSize: fontSize, focused: focused)
        view.follow(followed)
    }
}

final class TerminalView: UIScrollView, UIGestureRecognizerDelegate {
    static let margin: CGFloat = 10

    var onFit: (Int, Int) -> Void = { _, _ in }
    var onTap: () -> Void = {}
    var onHold: () -> Void = {}
    var onScroll: (Int) -> Void = { _ in }
    var onZoom: (CGFloat) -> Void = { _ in }

    private let page = Page()
    private let wheel = UIPanGestureRecognizer()
    private var wheeled: CGFloat = 0
    private var zoomedFrom: CGFloat = 12
    private var fitted: (cols: Int, rows: Int)?
    private var followed = 0

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        alwaysBounceVertical = true
        contentInsetAdjustmentBehavior = .never
        addSubview(page)
        addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tapped)))
        addGestureRecognizer(UILongPressGestureRecognizer(target: self, action: #selector(held(_:))))
        addGestureRecognizer(UIPinchGestureRecognizer(target: self, action: #selector(pinched(_:))))
        wheel.addTarget(self, action: #selector(wheeled(_:)))
        wheel.maximumNumberOfTouches = 1
        wheel.isEnabled = false
        addGestureRecognizer(wheel)
        isAccessibilityElement = true
        accessibilityLabel = "Terminal"
        accessibilityTraits = .allowsDirectInteraction
    }

    required init?(coder: NSCoder) { nil }

    func show(_ held: TerminalLines, palette: Palette, fontSize: CGFloat, focused: Bool) {
        let restyled = page.style(palette: palette, fontSize: fontSize)
        let moved = page.held != held
        guard restyled || moved || page.lit != focused else { return }
        let following = atEnd
        page.lit = focused
        if moved { page.take(held) }
        panGestureRecognizer.isEnabled = !held.alternate
        wheel.isEnabled = held.alternate
        if restyled { setNeedsLayout() }
        measure()
        if following { toEnd() }
        page.setNeedsDisplay()
    }

    func follow(_ count: Int) {
        guard count != followed else { return }
        followed = count
        toEnd()
    }

    override var accessibilityValue: String? {
        get { page.held.lines.suffix(max(page.held.rows, 1)).map { $0.map(\.text).joined() }.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines) }
        set {}
    }

    private var lastOffset: CGFloat { max(0, contentSize.height - bounds.height) }
    private var atEnd: Bool { contentOffset.y >= lastOffset - page.cell.height }
    private func toEnd() { if !isTracking { contentOffset.y = lastOffset } }

    private func measure() {
        let size = CGSize(width: bounds.width, height: CGFloat(page.held.lines.count) * page.cell.height + Space.s)
        if contentSize != size { contentSize = size }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if page.frame != bounds {
            let resized = page.frame.size != bounds.size
            let following = resized && contentOffset.y >= max(0, contentSize.height - page.frame.height) - page.cell.height
            page.frame = bounds
            if resized {
                measure()
                if following { toEnd() }
                page.frame = bounds
            }
            page.setNeedsDisplay()
        }
        let cols = Int((bounds.width - Self.margin * 2) / page.cell.width), rows = Int((bounds.height - Space.s) / page.cell.height)
        guard cols > 1, rows > 1, fitted?.cols != cols || fitted?.rows != rows else { return }
        fitted = (cols, rows)
        onFit(cols, rows)
    }

    @objc private func tapped() { onTap() }

    @objc private func held(_ press: UILongPressGestureRecognizer) { if press.state == .began { onHold() } }

    @objc private func pinched(_ pinch: UIPinchGestureRecognizer) {
        if pinch.state == .began { zoomedFrom = page.fontSize }
        if pinch.state == .changed { onZoom(zoomedFrom * pinch.scale) }
    }

    @objc private func wheeled(_ pan: UIPanGestureRecognizer) {
        if pan.state == .began { wheeled = 0 }
        let lines = Int((pan.translation(in: self).y - wheeled) / page.cell.height)
        guard lines != 0 else { return }
        wheeled += CGFloat(lines) * page.cell.height
        onScroll(lines)
    }

    /// The part on screen, drawn cell by cell where the scroll view has moved to.
    private final class Page: UIView {
        private struct Piece {
            var column: Int
            var width: Int
            var ground: CGColor?
            var line: CTLine
        }

        private(set) var held = TerminalLines()
        private(set) var cell = CGSize(width: 7, height: 15)
        private(set) var fontSize: CGFloat = 0
        var lit = false
        private var palette = Palette.fallbackDark
        private var ascent: CGFloat = 12
        private var fonts: [UIFont] = []
        private var drawn: [Int: [Piece]] = [:]

        override init(frame: CGRect) {
            super.init(frame: frame)
            isOpaque = false
            isUserInteractionEnabled = false
            contentMode = .redraw
        }

        required init?(coder: NSCoder) { nil }

        /// Takes the look, and says whether it changed.
        func style(palette: Palette, fontSize: CGFloat) -> Bool {
            guard self.palette != palette || self.fontSize != fontSize else { return false }
            self.palette = palette
            self.fontSize = fontSize
            let plain = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .regular), bold = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .bold)
            fonts = [plain, bold, Self.italic(plain), Self.italic(bold)]
            cell = CGSize(width: ("M" as NSString).size(withAttributes: [.font: plain]).width, height: plain.lineHeight.rounded(.up))
            ascent = plain.ascender + (cell.height - plain.lineHeight) / 2
            drawn = [:]
            return true
        }

        private static func italic(_ font: UIFont) -> UIFont {
            font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(.traitItalic)).map { UIFont(descriptor: $0, size: font.pointSize) } ?? font
        }

        func take(_ held: TerminalLines) {
            let same = zip(self.held.lines, held.lines).prefix { $0 == $1 }.count
            self.held = held
            drawn = drawn.filter { $0.key < same }
        }

        override func draw(_ rect: CGRect) {
            guard let context = UIGraphicsGetCurrentContext(), !fonts.isEmpty else { return }
            let top = frame.origin.y
            let first = max(0, Int(top / cell.height)), last = min(held.lines.count, Int((top + bounds.height) / cell.height) + 1)
            guard first < last else { return }
            if drawn.count > 1_000 { drawn = [:] }
            context.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
            for row in first..<last {
                let y = CGFloat(row) * cell.height - top
                let pieces = drawn[row] ?? pieces(of: held.lines[row])
                drawn[row] = pieces
                for piece in pieces {
                    let x = margin + CGFloat(piece.column) * cell.width
                    if let ground = piece.ground {
                        context.setFillColor(ground)
                        context.fill(CGRect(x: x, y: y, width: CGFloat(piece.width) * cell.width, height: cell.height))
                    }
                    context.textPosition = CGPoint(x: x, y: y + ascent)
                    CTLineDraw(piece.line, context)
                }
            }
            drawCursor(context, top: top)
        }

        private func drawCursor(_ context: CGContext, top: CGFloat) {
            guard let cursor = held.cursor else { return }
            let box = CGRect(x: margin + CGFloat(cursor.column) * cell.width, y: CGFloat(cursor.line) * cell.height - top, width: cell.width, height: cell.height)
            let ink = UIColor(palette.accent)
            guard lit else {
                context.setStrokeColor(ink.cgColor)
                context.stroke(box.insetBy(dx: 0.5, dy: 0.5), width: 1)
                return
            }
            context.setFillColor(ink.withAlphaComponent(0.55).cgColor)
            context.fill(box)
        }

        private func pieces(of runs: [TerminalRun]) -> [Piece] {
            var column = 0
            return runs.map { run in
                defer { column += run.width }
                let look = look(of: run)
                let line = CTLineCreateWithAttributedString(NSAttributedString(string: run.text, attributes: look.attributes))
                return Piece(column: column, width: run.width, ground: look.ground, line: line)
            }
        }

        private func look(of run: TerminalRun) -> (attributes: [NSAttributedString.Key: Any], ground: CGColor?) {
            let plainInk = palette.terminal("7"), plainGround = UIColor(palette.canvas)
            /// Bold text in one of the eight dim colors is drawn in its bright one, as terminals do.
            let named = run.ink.map { name in run.bold == true && (Int(name).map { $0 < 8 } ?? false) ? String(Int(name)! + 8) : name }
            var ink = named.map(palette.terminal) ?? plainInk, ground = run.ground.map(palette.terminal)
            if run.inverse == true { (ink, ground) = (ground ?? plainGround, ink) }
            if run.dim == true { ink = ink.withAlphaComponent(0.6) }
            var attributes: [NSAttributedString.Key: Any] = [.font: fonts[(run.bold == true ? 1 : 0) + (run.italic == true ? 2 : 0)], .foregroundColor: ink, .ligature: 0]
            if run.underline == true { attributes[.underlineStyle] = NSUnderlineStyle.single.rawValue }
            if run.struck == true { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            return (attributes, ground?.cgColor)
        }

        private var margin: CGFloat { TerminalView.margin }
    }
}
