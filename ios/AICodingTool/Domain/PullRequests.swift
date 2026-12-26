import Foundation

extension PullRequestLink {
    /// How it stands and what it still needs, in one line.
    var standing: String {
        var parts = [state.map(\.capitalized) ?? "Open on GitHub"]
        if state == "open" || state == "draft" {
            switch checks {
            case "passing": parts.append("checks passed")
            case "failing": parts.append("checks failed")
            case "pending": parts.append("checks running")
            default: break
            }
            switch review {
            case "approved": parts.append("approved")
            case "changes-requested": parts.append("changes requested")
            case "required": parts.append("needs review")
            default: break
            }
            if conflicts == true { parts.append("conflicts") }
        }
        return parts.joined(separator: " · ")
    }
}
