@testable import AICodingTool
import XCTest

final class PanelTests: XCTestCase {
    private func page(_ lines: [String], from: Int, top: Int, sequence: Int = 1, reset: Bool = false, cursor: TerminalCursor? = nil) -> TerminalPage {
        TerminalPage(sequence: sequence, top: top, cols: 80, rows: 2, alternate: false, from: from, lines: lines.map { [TerminalRun(text: $0)] }, reset: reset, cursor: cursor, applicationKeys: false, bracketedPaste: false)
    }

    func testTerminalKeepsWhatScrolledAwayAndRedrawsTheScreen() {
        var held = TerminalLines()
        held.take(page(["one", "tw"], from: 0, top: 0, reset: true, cursor: TerminalCursor(line: 1, column: 2)))
        held.take(page(["two", "three"], from: 1, top: 1, sequence: 2, cursor: TerminalCursor(line: 2, column: 5)))
        XCTAssertEqual(held.text, "one\ntwo\nthree")
        XCTAssertEqual(held.cursor, TerminalCursor(line: 2, column: 5))
        held.take(page(["fresh"], from: 40, top: 40, sequence: 3, reset: true, cursor: TerminalCursor(line: 40, column: 0)))
        XCTAssertEqual(held.text, "fresh")
        XCTAssertEqual(held.cursor?.line, 0, "lines are numbered from the first one held")
    }

    func testTerminalLetsGoOfItsOldestLines() {
        var held = TerminalLines()
        held.take(page((0 ..< TerminalLines.limit + 10).map(String.init), from: 0, top: TerminalLines.limit + 8, reset: true))
        XCTAssertEqual(held.lines.count, TerminalLines.limit)
        held.take(page(["last"], from: TerminalLines.limit + 9, top: TerminalLines.limit + 9, sequence: 2))
        XCTAssertEqual(held.lines.count, TerminalLines.limit)
        XCTAssertEqual(held.lines.last?.first?.text, "last")
        XCTAssertEqual(held.lines.first?.first?.text, "10")
    }

    func testTouchLandsWhereATurnedScreenShowsIt() {
        for (tilt, x, y) in [(SimulatorTilt.portrait, 0.1, 0.2), (.landscapeRight, 0.8, 0.1), (.upsideDown, 0.9, 0.8), (.landscapeLeft, 0.2, 0.9)] {
            let at = tilt.untilted(x, y)
            XCTAssertEqual(at.x, 0.1, accuracy: 0.001, "\(tilt)")
            XCTAssertEqual(at.y, 0.2, accuracy: 0.001, "\(tilt)")
        }
    }
}
