import Foundation

/// Home's conversation in the desktop's order: news of its threads left out where a reply tells it,
/// and each thread it started standing where it began.
struct HomeTimeline: Equatable {
    var blocks: [TranscriptBlock] = []
    /// Threads that stand above every block.
    var leading: [MobileMember] = []
    /// Threads that stand after a block, by its key.
    var after: [String: [MobileMember]] = [:]
    /// Threads that stand after the newest turn, below any reply still being written.
    var trailing: [MobileMember] = []

    /// A user's or the system's message on its own, or everything the agent did between two of those.
    private struct Entry {
        var blocks: [TranscriptBlock]
        var turn: Bool
        var update: Bool
    }

    /// With older messages left out, a thread started before the first one here belongs among those.
    init(_ transcript: [TranscriptBlock], members: [MobileMember], running: Bool, omitted: Int) {
        var entries: [Entry] = []
        for block in transcript {
            if case .message(_, let message, _) = block, message.kind != "assistant" {
                entries.append(Entry(blocks: [block], turn: false, update: message.update == true))
            } else if entries.last?.turn == true {
                entries[entries.count - 1].blocks.append(block)
            } else {
                entries.append(Entry(blocks: [block], turn: true, update: false))
            }
        }
        let told = entries.indices.filter { index in
            let answered = index + 1 < entries.count ? entries[index + 1].turn : running
            return !entries[index].update || !answered
        }.map { entries[$0] }
        blocks = told.flatMap(\.blocks)

        let started = members.filter { $0.startedAt != nil }.sorted { $0.startedAt! < $1.startedAt! }
        for member in started {
            guard let index = told.lastIndex(where: { $0.blocks[0].at <= member.startedAt! }) else {
                if omitted == 0 { leading.append(member) }
                continue
            }
            if index == told.count - 1, told[index].turn { trailing.append(member) } else { after[told[index].blocks.last!.id, default: []].append(member) }
        }
    }
}

extension TranscriptBlock {
    /// When it began.
    var at: Double {
        switch self {
        case .message(_, let message, _): message.at
        case .tools(_, _, let calls): calls.first?.at ?? 0
        }
    }
}

extension MobileHome {
    static let title = "Home"

    /// What a fresh start left going, so forgetting the conversation never reads as dropping its work.
    var forgotten: String {
        let left = running == 0 ? "" : running == 1
            ? " Your thread is still running, and Home will tell you when it finishes."
            : " Your \(running) threads are still running, and Home will tell you when they finish."
        return "Home has forgotten the last conversation.\(left)"
    }
}
