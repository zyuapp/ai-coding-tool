@testable import AICodingTool
import XCTest

final class ThreadListTests: XCTestCase {
    private let studio = URL(string: "https://studio.ts.net")!
    private let laptop = URL(string: "https://laptop.ts.net")!

    private func entry(_ id: String, at: Double, project: String? = nil, status: String = "idle", coordinator: Bool? = nil, lead: String? = nil) -> MobileThreadEntry {
        MobileThreadEntry(id: id, title: id, projectId: project, projectName: project, status: status, lastActivityAt: at, unread: false, attention: false, coordinator: coordinator, lead: lead)
    }

    private func computer(_ origin: URL, _ activity: MobileActivity, reach: ComputerReach = .live) -> ComputerThreads {
        let all = activity.priority + activity.running + activity.threads + activity.snoozed
        let groups = Dictionary(grouping: all, by: \.projectId).map { MobileProjectGroup(projectId: $0.key, name: $0.key ?? "Recents", threads: $0.value) }
        return ComputerThreads(origin: origin, name: origin.host()!, reach: reach, loaded: true, groups: groups, activity: activity, marksRead: true)
    }

    private func ids(_ rows: [ListedThread]) -> [String] { rows.map(\.thread.id) }

    func testComputersRankTogetherWithEachRowNamingItsOwn() {
        let list = ThreadList([
            computer(studio, MobileActivity(running: [entry("s-run", at: 1)], threads: [entry("s-new", at: 9), entry("s-old", at: 2)])),
            computer(laptop, MobileActivity(running: [entry("l-run", at: 8)], threads: [entry("l-mid", at: 5)])),
        ])
        XCTAssertEqual(ids(list.threads), ["s-new", "l-mid", "s-old"])
        XCTAssertEqual(list.threads.map(\.computer), ["studio.ts.net", "laptop.ts.net", "studio.ts.net"])
        XCTAssertEqual(ids(list.running), ["s-run", "l-run"], "a run that speaks moves no row")
    }

    func testAnOnlyComputerIsNeverNamedNorDimmed() {
        let list = ThreadList([computer(studio, MobileActivity(running: [entry("run", at: 1)]), reach: .away)])
        XCTAssertEqual(ids(list.running), ["run"])
        XCTAssertNil(list.running[0].computer)
        XCTAssertFalse(list.running[0].away)
    }

    func testAComputerOutOfReachKeepsItsRowsAndClaimsNoWork() {
        let list = ThreadList([
            computer(studio, MobileActivity(running: [entry("s-run", at: 5)], threads: [entry("s-idle", at: 7)]), reach: .away),
            computer(laptop, MobileActivity(running: [entry("l-run", at: 6)])),
        ])
        XCTAssertEqual(ids(list.running), ["l-run"])
        XCTAssertEqual(ids(list.threads), ["s-idle", "s-run"])
        XCTAssertTrue(list.threads.allSatisfy(\.away))
    }

    func testAThreadLedFromAnotherComputerIsDrawnOnceWhileItsCoordinatorIsListed() {
        let computers = [
            computer(studio, MobileActivity(threads: [entry("lead", at: 3, project: "app", coordinator: true)])),
            computer(laptop, MobileActivity(running: [entry("led", at: 4, project: "site", lead: "lead"), entry("home-led", at: 4, lead: "home")])),
        ]
        XCTAssertEqual(ids(ThreadList(computers).running), ["home-led"], "Home has no row to speak for its threads")
        XCTAssertEqual(ids(ThreadList(computers, picked: [laptop.absoluteString]).running), ["led", "home-led"])
        XCTAssertEqual(ids(ThreadList(computers, project: "site").running), ["led"])
    }

    func testAFilterNamingOnlyForgottenComputersShowsEveryOne() {
        let computers = [computer(studio, MobileActivity(threads: [entry("s", at: 1)])), computer(laptop, MobileActivity(threads: [entry("l", at: 2)]))]
        XCTAssertEqual(ids(ThreadList(computers, picked: [studio.absoluteString]).threads), ["s"])
        XCTAssertEqual(ids(ThreadList(computers, picked: ["https://gone.ts.net"]).threads), ["l", "s"])
    }

    func testANewThreadStartsWhereWorkLastHappenedOnAComputerInReach() {
        let away = computer(studio, MobileActivity(threads: [entry("s", at: 9, project: "app")]), reach: .away)
        let live = computer(laptop, MobileActivity(threads: [entry("l", at: 2, project: "site"), entry("older", at: 1, project: "blog")]))
        let start = ThreadList.start([away, live], chosen: nil)
        XCTAssertEqual(start?.origin, laptop)
        XCTAssertEqual(start?.project?.projectId, "site")
        XCTAssertEqual(ThreadList.start([away, live], picked: [studio.absoluteString], chosen: nil)?.origin, laptop, "the list's filter never holds a thread to a computer out of reach")
        XCTAssertEqual(ThreadList.start([away, live], chosen: "blog")?.project?.projectId, "blog")
    }
}
