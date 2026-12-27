@testable import AICodingTool
import XCTest

final class HomeTests: XCTestCase {
    private func message(_ kind: String, _ text: String, at: Double, update: Bool? = nil) -> MobileMessage {
        MobileMessage(kind: kind, text: text, at: at, update: update)
    }

    private func member(_ id: String, startedAt: Double?) -> MobileMember {
        MobileMember(id: id, title: id, status: "idle", startedAt: startedAt)
    }

    private func timeline(_ messages: [MobileMessage], members: [MobileMember] = [], running: Bool = false, omitted: Int = 0) -> HomeTimeline {
        HomeTimeline(Format.transcriptBlocks(messages, omitted: omitted), members: members, running: running, omitted: omitted)
    }

    private func texts(_ timeline: HomeTimeline) -> [String] {
        timeline.blocks.compactMap { if case .message(_, let message, _) = $0 { message.text } else { nil } }
    }

    func testNewsOfAThreadShowsOnlyWhereNoReplyTellsIt() {
        let news = message("user", "Tests finished", at: 3, update: true)
        let told = [message("user", "go", at: 1), message("assistant", "Started", at: 2), news]
        XCTAssertEqual(texts(timeline(told)), ["go", "Started", "Tests finished"])
        XCTAssertEqual(texts(timeline(told, running: true)), ["go", "Started"])
        XCTAssertEqual(texts(timeline(told + [message("assistant", "They pass", at: 4)])), ["go", "Started", "They pass"])
        XCTAssertEqual(texts(timeline(told + [message("user", "and?", at: 4)])), ["go", "Started", "Tests finished", "and?"])
    }

    func testAThreadStandsAfterTheTurnThatStartedIt() {
        let messages = [
            message("user", "go", at: 1), message("tool", "start_thread", at: 2), message("assistant", "Started", at: 5),
            message("user", "Tests finished", at: 8, update: true), message("assistant", "They pass", at: 9),
        ]
        let home = timeline(messages, members: [member("late", startedAt: 10), member("second", startedAt: 4), member("first", startedAt: 3), member("bygone", startedAt: nil)])
        XCTAssertEqual(home.after["2-5"]?.map(\.id), ["first", "second"], "below the turn's answer, oldest first")
        XCTAssertEqual(home.trailing.map(\.id), ["late"], "below what the newest turn is still writing")
        XCTAssertEqual(home.after.count, 1)
    }

    func testAThreadFromBeforeTheMessagesHereStandsAboveThemOnlyWhenNoneAreLeftOut() {
        let messages = [message("user", "go", at: 5)]
        XCTAssertEqual(timeline(messages, members: [member("m", startedAt: 1)]).leading.map(\.id), ["m"])
        XCTAssertEqual(timeline(messages, members: [member("m", startedAt: 1)], omitted: 3).leading, [])
    }
}
