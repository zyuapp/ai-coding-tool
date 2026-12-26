@testable import AICodingTool
import XCTest

final class ReviewTests: XCTestCase {
    private let rows = Diff.rows("@@ -1,3 +1,3 @@\n same\n-old\n+new\n more\n@@ -10 +10 @@\n-x\n+y\n")

    func testCommentQuotesPickedLinesAsTheDesktopDoes() throws {
        let pick = try XCTUnwrap(DiffPick(path: "src/a.js", row: rows[3].id).tapping(rows[1], path: "src/a.js", in: rows))
        let span = try XCTUnwrap(pick.span(in: rows))
        let comment = Diff.comment(on: pick, rows: rows[span], range: .uncommitted, note: "Why?", id: "c1")
        XCTAssertEqual(comment.quote, "src/a.js:L1-L2\n same\n-old\n+new")
        XCTAssertEqual(DiffPick(comment)?.span(in: rows), span)
        let removed = DiffPick(path: "src/a.js", row: rows[2].id)
        XCTAssertEqual(Diff.comment(on: removed, rows: rows[2...2], range: .uncommitted, note: "", id: "c2").anchor, .diff(comparison: "uncommitted", path: "src/a.js", start: rows[2].id, end: rows[2].id, side: "old"))
    }

    func testPickNeverJumpsAHunkOrAFile() {
        let pick = DiffPick(path: "a.js", row: rows[1].id)
        XCTAssertEqual(pick.tapping(rows[6], path: "a.js", in: rows), DiffPick(path: "a.js", row: rows[6].id), "lines between two hunks were never shown")
        XCTAssertEqual(pick.tapping(rows[3], path: "b.js", in: rows), DiffPick(path: "b.js", row: rows[3].id))
        XCTAssertNil(pick.tapping(rows[1], path: "a.js", in: rows), "the only line picked is let go of")
        XCTAssertNil(pick.span(in: Array(rows.dropFirst(2))), "a line the patch no longer has")
    }

    func testViewedFileIsViewedUntilItChanges() {
        var review = Review()
        let file = DiffFileSummary(path: "a.js", previousPath: nil, status: "modified", additions: 1, deletions: 1, binary: false)
        review.setViewed(file, true)
        XCTAssertTrue(review.isViewed(file))
        var changed = file
        changed.additions = 2
        XCTAssertFalse(review.isViewed(changed))
        review.range = .commit(commit: "abcdef1")
        XCTAssertFalse(review.isViewed(file), "each comparison is ticked off on its own")
    }

    func testPatchOfAFileWithWindowsLineEnds() {
        XCTAssertEqual(Diff.rows("@@ -1 +1,2 @@\r\n one\r\n+two\r\n").map(\.text).dropFirst(), ["one", "two"])
    }

    func testHashesAloneInCodeAreCommits() {
        XCTAssertEqual(CommitHash.named(in: "In `84725c4`, not `git show 84725c4`, `1234`, or 84725c4."), ["84725c4"])
    }
}
