import Foundation

/// When an automation runs, as a phone picks it: one of the usual repeats, one moment, or a cron
/// expression written by hand. Times are the computer's own, as its scheduler reads them.
struct Schedule: Equatable {
    enum Repeat: String, CaseIterable, Identifiable {
        case minutes, hourly, daily, weekdays, weekly, once, custom
        var id: String { rawValue }

        var label: String {
            switch self {
            case .minutes: "Every few minutes"
            case .hourly: "Every hour"
            case .daily: "Every day"
            case .weekdays: "Weekdays"
            case .weekly: "Every week"
            case .once: "Once"
            case .custom: "Custom"
            }
        }
    }

    static let intervals = [1, 2, 5, 10, 15, 20, 30]
    static let weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
    private static let nicknames = ["@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *", "@monthly": "0 0 1 * *", "@weekly": "0 0 * * 0", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@hourly": "0 * * * *"]

    var repeats = Repeat.daily
    var interval = 15
    var hour = 9
    var minute = 0
    var weekday = 1
    var moment = Date().addingTimeInterval(3600)
    var cron = ""

    /// A new schedule: every day at nine.
    init() {}

    init(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        cron = trimmed
        repeats = .custom
        if trimmed.contains("-"), let at = Self.moment(trimmed) {
            repeats = .once
            moment = at
            return
        }
        let fields = (Self.nicknames[trimmed.lowercased()] ?? trimmed).split(whereSeparator: \.isWhitespace).map(String.init)
        guard fields.count == 5, fields[2] == "*", fields[3] == "*" else { return }
        if fields[0].hasPrefix("*/"), let every = Int(fields[0].dropFirst(2)), Self.intervals.contains(every), fields[1] == "*", fields[4] == "*" {
            repeats = .minutes
            interval = every
            return
        }
        if fields[0] == "*", fields[1] == "*", fields[4] == "*" {
            repeats = .minutes
            interval = 1
            return
        }
        guard let at = Int(fields[0]), (0..<60).contains(at) else { return }
        if fields[1] == "*", fields[4] == "*" {
            repeats = .hourly
            minute = at
            return
        }
        guard let on = Int(fields[1]), (0..<24).contains(on) else { return }
        switch fields[4] {
        case "*": repeats = .daily
        case "1-5": repeats = .weekdays
        default:
            guard let day = Int(fields[4]), (0..<7).contains(day) else { return }
            repeats = .weekly
            weekday = day
        }
        minute = at
        hour = on
    }

    /// Whether it says when: a cron expression has five fields, or is one of its nicknames.
    var complete: Bool { repeats != .custom || Self.nicknames[text] != nil || text.split(whereSeparator: \.isWhitespace).count == 5 }

    /// What the computer's scheduler reads.
    var text: String {
        switch repeats {
        case .minutes: interval == 1 ? "* * * * *" : "*/\(interval) * * * *"
        case .hourly: "\(minute) * * * *"
        case .daily: "\(minute) \(hour) * * *"
        case .weekdays: "\(minute) \(hour) * * 1-5"
        case .weekly: "\(minute) \(hour) * * \(weekday)"
        case .once: Self.stamp.string(from: moment)
        case .custom: cron.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    /// The schedule read back, or as written when it is too unusual to say simply.
    var words: String {
        switch repeats {
        case .minutes: interval == 1 ? "Every minute" : "Every \(interval) minutes"
        case .hourly: "Every hour at :\(minute < 10 ? "0" : "")\(minute)"
        case .daily: "Every day at \(clock)"
        case .weekdays: "Weekdays at \(clock)"
        case .weekly: "Every \(Self.weekdays[weekday]) at \(clock)"
        case .once: "Once, \(moment.formatted(.dateTime.month(.abbreviated).day().hour().minute()))"
        case .custom: text
        }
    }

    /// The hour and minute as a date, which is what a time picker edits.
    var time: Date {
        get { Calendar.current.date(bySettingHour: hour, minute: minute, second: 0, of: Date()) ?? Date() }
        set {
            let parts = Calendar.current.dateComponents([.hour, .minute], from: newValue)
            hour = parts.hour ?? hour
            minute = parts.minute ?? minute
        }
    }

    private var clock: String { time.formatted(date: .omitted, time: .shortened) }

    private static let stamp: ISO8601DateFormatter = {
        let format = ISO8601DateFormatter()
        format.formatOptions = [.withInternetDateTime]
        return format
    }()

    /// A one-time schedule's moment. One written without a zone is in this phone's.
    private static func moment(_ text: String) -> Date? {
        if let at = stamp.date(from: text) { return at }
        let plain = DateFormatter()
        plain.locale = Locale(identifier: "en_US_POSIX")
        for format in ["yyyy-MM-dd'T'HH:mm:ss.SSSXXXXX", "yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd"] {
            plain.dateFormat = format
            if let at = plain.date(from: text) { return at }
        }
        return nil
    }
}

extension MobileAutomation {
    /// When it runs next: a pause and a missed one-time run both have no next run.
    func status(now: Date) -> String {
        if paused { return "Paused" }
        guard let nextRunAt else { return "Missed" }
        let seconds = max(0, (nextRunAt / 1000 - now.timeIntervalSince1970).rounded())
        if seconds < 60 { return "in \(Int(seconds))s" }
        if seconds < 3_600 { return "in \(Int((seconds / 60).rounded()))m" }
        if seconds < 86_400 { return "in \(Int((seconds / 3_600).rounded()))h" }
        return Format.moment(nextRunAt, now: now)
    }

    /// Whether it is alive and has ever found anything, as the desktop's panel lists it.
    func facts(now: Date) -> [(label: String, value: String)] {
        var facts = [("Runs", String(runCount)), ("Last run", last.map { "\(($0.status ?? "ran").capitalized), \(Format.moment($0.at, now: now))" } ?? "Never"), ("Last found", lastFoundAt.map { Format.moment($0, now: now) } ?? "Nothing yet")]
        if let lastChecked { facts.append(("Last checked", "\(lastChecked.note) \(Format.moment(lastChecked.at, now: now))")) }
        if let overruns { facts.append(("Dropped", "\(overruns) for overrunning")) }
        return facts.map { (label: $0.0, value: $0.1) }
    }
}
