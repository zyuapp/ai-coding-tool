import Foundation

/// A coordinator's threads by what they need from the user, in the order its overview lists them.
struct OverviewGroup: Identifiable, Equatable {
    var id: String
    var label: String
    var members: [MobileMember]

    private static let labels = [("needs", "Needs You"), ("review", "Ready for Review"), ("working", "Working"), ("done", "Done"), ("resolved", "Resolved")]

    static func of(_ members: [MobileMember]) -> [OverviewGroup] {
        labels.compactMap { id, label in
            let own = members.filter { $0.overviewGroup == id }
            return own.isEmpty ? nil : OverviewGroup(id: id, label: label, members: own)
        }
    }
}

extension MobileMember {
    /// The group the computer files it under. An older one says only whether it runs or waits, and a newer one may name a group this app has no list for.
    var overviewGroup: String {
        if let group, ["needs", "review", "working", "done", "resolved"].contains(group) { return group }
        return status == "awaiting-approval" ? "needs" : status == "running" ? "working" : "done"
    }

    /// How it stands, and whether its computer can be heard from.
    var said: String {
        let line = line ?? Format.statusLabel(status) ?? "Idle"
        return online == false ? "\(line) · Offline" : line
    }

    /// Where it runs, when that is not the project's own checkout on this computer.
    var whereabouts: String? {
        let places = [computer, worktree].compactMap { $0 }
        return places.isEmpty ? nil : places.joined(separator: " · ")
    }
}

extension MobileThreadView {
    /// Every thread it suggested, with the ones an older computer keeps apart for paired computers among them.
    var suggested: [MobileSuggestion] {
        (suggestions ?? []) + (requests ?? []).map { request in
            var suggestion = request
            suggestion.computer = request.computer ?? request.elsewhere?.computer
            return suggestion
        }
    }

    /// The suggestions named, as the commands that start or dismiss them take them: together, but for the ones an older computer keeps apart, which it takes one at a time.
    func batches(_ ids: [String]) -> [[String]] {
        let apart = Set((requests ?? []).map(\.id))
        let together = ids.filter { !apart.contains($0) }
        return (together.isEmpty ? [] : [together]) + ids.filter(apart.contains).map { [$0] }
    }
}

extension Array where Element == MobileMember {
    /// How many need the user and how many work, as the strip above a coordinator's conversation says it.
    var standing: (waiting: Int, working: Int) {
        (filter { $0.overviewGroup == "needs" }.count, filter { $0.overviewGroup == "working" }.count)
    }
}
