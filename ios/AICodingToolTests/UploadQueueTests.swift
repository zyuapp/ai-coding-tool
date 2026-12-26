import XCTest
@testable import AICodingTool

@MainActor
final class UploadQueueTests: XCTestCase {
    private func send(_ id: String, to taskId: String?, length: Int = 40_000) -> MobileClientMessage {
        .command(requestId: id, command: .taskSend(taskId: taskId, text: String(repeating: "é", count: length)))
    }

    /// Everything the queue still has to send, as the computer puts it together from what it already holds.
    private func drain(_ queue: inout UploadQueue, onto held: String = "") throws -> [String] {
        var whole: [String] = [], text = held
        while let sent = queue.next() {
            let json = try JSONDecoder().decode(JSONValue.self, from: Data(sent.utf8))
            if json["kind"]?.stringValue == "part" {
                guard case .number(let at) = json["at"] else { return whole }
                text = String(decoding: Array(text.utf16).prefix(Int(at)), as: UTF16.self) + (json["text"]?.stringValue ?? "")
                if json["last"] == .bool(true) { whole.append(text); text = "" }
            } else {
                whole.append(sent)
            }
            _ = queue.arrived(after: 2)
        }
        return whole
    }

    func testOnlyWhatWouldLandInTheWrongPlaceWaitsBehindAnUpload() {
        var queue = UploadQueue()
        XCTAssertTrue(queue.take(send("photo", to: "a"), done: nil))
        XCTAssertFalse(queue.take(.command(requestId: "1", command: .select("b")), done: nil))
        XCTAssertFalse(queue.take(.command(requestId: "2", command: .select("a")), done: nil))
        XCTAssertFalse(queue.take(.command(requestId: "3", command: .runCancel(taskId: "a")), done: nil))
        XCTAssertFalse(queue.take(.saved(sequence: 1), done: nil))
        XCTAssertTrue(queue.take(send("words", to: "a", length: 1), done: nil), "a second message to a thread keeps its place")

        var unnamed = UploadQueue()
        XCTAssertTrue(unnamed.take(send("new", to: nil), done: nil))
        XCTAssertTrue(unnamed.take(.command(requestId: "1", command: .select("b")), done: nil), "a new thread starts from what the phone has open")
    }

    func testAnUploadTheLineDroppedCarriesOnFromTheLastPartThatArrived() throws {
        let message = send("photo", to: "a")
        var queue = UploadQueue()
        _ = queue.take(message, done: nil)
        let first = try JSONDecoder().decode(JSONValue.self, from: Data(try XCTUnwrap(queue.next()).utf8))
        _ = queue.arrived(after: 2)
        _ = queue.next()
        _ = queue.lineLost()
        XCTAssertTrue(queue.isEmpty)

        XCTAssertTrue(queue.take(message, done: nil))
        let resumed = try XCTUnwrap(drain(&queue, onto: first["text"]?.stringValue ?? "").first)
        XCTAssertEqual(try JSONDecoder().decode(JSONValue.self, from: Data(resumed.utf8)), message.json)
    }

    func testAnUploadTheComputerAlreadyAnsweredStops() throws {
        var queue = UploadQueue()
        _ = queue.take(send("photo", to: "a"), done: nil)
        _ = queue.take(send("words", to: "a", length: 1), done: nil)
        _ = queue.next()
        queue.settled("photo")
        _ = queue.arrived(after: 2)
        let after = try XCTUnwrap(queue.next())
        XCTAssertTrue(after.contains("\"words\""))
        _ = queue.arrived(after: 2)
        XCTAssertTrue(queue.isEmpty)
    }
}
