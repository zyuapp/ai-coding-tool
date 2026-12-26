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

    /// Where it runs, when that is not the project's own checkout on this computer.
    var whereabouts: String? {
        let places = [computer, worktree].compactMap { $0 }
        return places.isEmpty ? nil : places.joined(separator: " · ")
    }
}

extension Array where Element == MobileMember {
    /// How many need the user and how many work, as the strip above a coordinator's conversation says it.
    var standing: (waiting: Int, working: Int) {
        (filter { $0.overviewGroup == "needs" }.count, filter { $0.overviewGroup == "working" }.count)
    }
}
