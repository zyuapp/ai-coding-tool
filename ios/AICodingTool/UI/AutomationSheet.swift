import SwiftUI

/// A thread's schedule: when it runs, what it says, and how it has gone. With none yet, the form makes one.
struct AutomationSheet: View {
    var automation: MobileAutomation?
    var onSave: (AutomationPlan) -> Void
    var onUpdate: (AutomationPatch) -> Void
    var onRun: () -> Void
    var onRemove: () -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @Environment(\.phone) private var phone
    @State private var schedule: Schedule
    @State private var prompt: String
    @State private var surfaceWhen: String
    @State private var endsWhen: String
    @State private var removing = false
    /// Sent, with the computer yet to say it took it.
    @State private var saving = false

    init(automation: MobileAutomation?, onSave: @escaping (AutomationPlan) -> Void, onUpdate: @escaping (AutomationPatch) -> Void, onRun: @escaping () -> Void, onRemove: @escaping () -> Void) {
        self.automation = automation
        self.onSave = onSave
        self.onUpdate = onUpdate
        self.onRun = onRun
        self.onRemove = onRemove
        _schedule = State(initialValue: automation.map { Schedule($0.schedule) } ?? Schedule())
        _prompt = State(initialValue: automation?.prompt ?? "")
        _surfaceWhen = State(initialValue: automation?.surfaceWhen ?? "")
        _endsWhen = State(initialValue: automation?.endsWhen ?? "")
    }

    private var said: String { prompt.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var surface: String { schedule.repeats == .once ? "" : surfaceWhen.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var ends: String { endsWhen.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var rescheduled: Bool { automation.map { Schedule($0.schedule).text != schedule.text } ?? true }
    private var changed: Bool {
        guard let automation else { return true }
        return rescheduled || said != automation.prompt || surface != automation.surfaceWhen ?? "" || ends != automation.endsWhen ?? ""
    }
    private var ready: Bool {
        !said.isEmpty && changed && schedule.complete && !saving && !(schedule.repeats == .once && rescheduled && schedule.moment <= Date())
    }

    var body: some View {
        SheetFrame(title: automation == nil ? "New Automation" : "Automation") {
            List {
                if let automation { standing(automation) }
                when
                Section {
                    TextField("What each run should do", text: $prompt, axis: .vertical).lineLimit(3...12).sheetRow()
                } header: {
                    SectionLabel("Prompt")
                }
                if schedule.repeats != .once {
                    Section {
                        TextField("Every run", text: $surfaceWhen, axis: .vertical).lineLimit(1...4).sheetRow()
                    } header: {
                        SectionLabel("Notify me when")
                    }
                }
                Section {
                    TextField("Repeats until removed", text: $endsWhen, axis: .vertical).lineLimit(1...4).sheetRow()
                } header: {
                    SectionLabel("Stop when")
                }
                if automation != nil {
                    Section {
                        Button("Remove Automation", role: .destructive) { removing = true }
                            .foregroundStyle(palette.danger)
                            .sheetRow()
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
        } actions: {
            SheetConfirm(label: automation == nil ? "Create" : "Save", enabled: ready, onCancel: { dismiss() }, onConfirm: save)
        }
        .onChange(of: automation) { if saving { dismiss() } }
        .onChange(of: phone?.notice) { if phone?.notice != nil { saving = false } }
        .task(id: saving) {
            guard saving else { return }
            try? await Task.sleep(for: .seconds(8))
            if !Task.isCancelled { saving = false }
        }
        .presentationDetents([.large])
        .interactiveDismissDisabled(automation == nil ? !said.isEmpty : changed)
        .confirmationDialog("Remove this automation?", isPresented: $removing, titleVisibility: .visible) {
            Button("Remove", role: .destructive) {
                dismiss()
                onRemove()
            }
        } message: {
            Text("The thread stays, and nothing runs on a schedule any more.")
        }
    }

    /// How the schedule stands, with what can be done to it now.
    private func standing(_ automation: MobileAutomation) -> some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            VStack(alignment: .leading, spacing: Space.m) {
                HStack(alignment: .firstTextBaseline) {
                    Text(Schedule(automation.schedule).words).font(.headline).foregroundStyle(palette.ink)
                    Spacer(minLength: Space.s)
                    Text(automation.status(now: context.date))
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(automation.paused || automation.nextRunAt == nil ? palette.muted : palette.accent)
                }
                VStack(spacing: 6) {
                    ForEach(automation.facts(now: context.date), id: \.label) { fact in
                        HStack(alignment: .firstTextBaseline) {
                            Text(fact.label).foregroundStyle(palette.muted)
                            Spacer(minLength: Space.m)
                            Text(fact.value).foregroundStyle(palette.inkDim).multilineTextAlignment(.trailing)
                        }
                        .font(.footnote)
                        .accessibilityElement(children: .combine)
                    }
                }
                HStack(spacing: 10) {
                    Button { onUpdate(AutomationPatch(paused: !automation.paused)) } label: {
                        ActionLabel(title: automation.paused ? "Resume" : "Pause", symbol: automation.paused ? "play.fill" : "pause.fill", prominent: automation.paused)
                    }
                    .buttonStyle(.press)
                    Button {
                        dismiss()
                        onRun()
                    } label: {
                        ActionLabel(title: "Run Now", symbol: "bolt.fill", prominent: false)
                    }
                    .buttonStyle(.press)
                }
            }
            .padding(.vertical, Space.xs)
        }
        .sheetRow()
    }

    private var when: some View {
        Section {
            Picker("Repeat", selection: $schedule.repeats) {
                ForEach(Schedule.Repeat.allCases) { Text($0.label).tag($0) }
            }
            .tint(palette.accent)
            .sheetRow()
            switch schedule.repeats {
            case .minutes:
                Picker("Every", selection: $schedule.interval) {
                    ForEach(Schedule.intervals, id: \.self) { Text($0 == 1 ? "1 minute" : "\($0) minutes").tag($0) }
                }
                .tint(palette.accent)
                .sheetRow()
            case .hourly:
                Picker("At minute", selection: $schedule.minute) {
                    ForEach(0..<60, id: \.self) { Text(String(format: ":%02d", $0)).tag($0) }
                }
                .tint(palette.accent)
                .sheetRow()
            case .daily, .weekdays:
                clock
            case .weekly:
                Picker("On", selection: $schedule.weekday) {
                    ForEach(Schedule.weekdays.indices, id: \.self) { Text(Schedule.weekdays[$0]).tag($0) }
                }
                .tint(palette.accent)
                .sheetRow()
                clock
            case .once:
                DatePicker("At", selection: $schedule.moment, in: Date()...).tint(palette.accent).sheetRow()
            case .custom:
                TextField("0 8 * * *", text: $schedule.cron)
                    .font(.body.monospaced())
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .sheetRow()
            }
        } header: {
            SectionLabel("When")
        } footer: {
            if schedule.repeats == .custom {
                Text("Five cron fields: minute, hour, day, month, weekday.").foregroundStyle(palette.muted)
            } else if schedule.repeats != .once, schedule.repeats != .minutes {
                Text("In your computer's time zone.").foregroundStyle(palette.muted)
            }
        }
    }

    private var clock: some View {
        DatePicker("At", selection: $schedule.time, displayedComponents: .hourAndMinute).tint(palette.accent).sheetRow()
    }

    /// The sheet stays until the computer has taken the schedule, since it may turn one down. With the line down it is sent later.
    private func save() {
        if phone?.live == true { saving = true } else { dismiss() }
        guard let automation else {
            return onSave(AutomationPlan(prompt: said, schedule: schedule.text, surfaceWhen: surface.isEmpty ? nil : surface, endsWhen: ends.isEmpty ? nil : ends))
        }
        onUpdate(AutomationPatch(
            prompt: said != automation.prompt ? said : nil,
            schedule: rescheduled ? schedule.text : nil,
            surfaceWhen: surface != automation.surfaceWhen ?? "" ? surface : nil,
            endsWhen: ends != automation.endsWhen ?? "" ? ends : nil
        ))
    }
}
