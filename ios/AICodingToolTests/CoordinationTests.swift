@testable import AICodingTool
import XCTest

final class CoordinationTests: XCTestCase {
    func testThreadsAreListedByWhatTheyNeedWhateverTheComputerSays() {
        func member(_ id: String, _ status: String, _ group: String? = nil) -> MobileMember { MobileMember(id: id, title: id, status: status, group: group) }
        let groups = OverviewGroup.of([
            member("old-waiting", "awaiting-approval"), member("old-running", "running"), member("old-idle", "idle"),
            member("filed", "idle", "resolved"), member("asks", "idle", "needs"), member("newer", "running", "somewhere-new"),
        ])
        XCTAssertEqual(groups.map(\.id), ["needs", "working", "done", "resolved"])
        XCTAssertEqual(groups.map { $0.members.map(\.id) }, [["old-waiting", "asks"], ["old-running", "newer"], ["old-idle"], ["filed"]])
    }
}
