import AVFoundation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// The composer sits above the keyboard and never scrolls with the transcript. Return inserts a
/// newline; sending is the button, or Command-Return on a hardware keyboard.
/// A command of this thread's the computer turned down: a message's words, or the question it answered or dismissed.
struct ComposerReturned: Equatable {
    var id: String
    var text: String?
    var answer: String?
    var enclosed = Enclosed()
}

struct ComposerView<Above: View>: View {
    var model: PhoneModel
    var draftKey: String
    var running: Bool
    var settings: MobileThreadSettings
    var question: PendingQuestion?
    var returned: ComposerReturned?
    /// The words, and what goes with them.
    var onSend: (String, Enclosed) -> Void
    var onSteer: ((String, Enclosed) -> Void)?
    var onStop: (() -> Void)?
    var onAnswer: ((PendingQuestion, String) -> Void)?
    var onDismiss: ((PendingQuestion) -> Void)?
    var quick: QuickSettings
    /// Where the "/" menu is read from; nil offers none.
    var commandScope: PhoneModel.CommandScope?
    @ViewBuilder var above: Above

    @Environment(\.palette) private var palette
    @State private var draft = ""
    @State private var selection: TextSelection?
    @State private var given: String?
    @State private var choosingFiles = false
    @State private var marking: PickedImage?
    @State private var tray: ComposerTray?
    @State private var shooting = false
    @State private var picking = false
    @State private var picked: [PhotosPickerItem] = []
    @State private var sent = 0
    /// The words last sent, which a late edit from the system, such as dictation finishing, must not put back.
    @State private var lastSent: (text: String, at: Date)?
    @State private var finishing = false
    @State private var dictation = DictationTrace()
    @State private var recorder = VoiceRecorder()
    @State private var talk: TalkPhase = .idle
    @State private var talkCancelling = false
    @State private var talkReleased = false
    @State private var talkNote: String?
    @State private var fileNote: String?
    @State private var heard = 0
    @State private var talkEnded = false
    /// A finger is on the microphone, so only the touch's first report starts or finishes anything.
    @State private var talkTouching = false
    /// The press outlasted a tap, so letting go adds the words and sliding up cancels.
    @State private var talkHeld = false
    /// A tap left the microphone listening, until the next press adds the words.
    @State private var talkHandsFree = false
    /// Names the recording being written down, so words for one that was dropped change nothing.
    @State private var talkRound = 0
    @State private var pressedAt = Date.distantPast
    @State private var commandsPicked = 0
    @GestureState private var pressing = false
    @Environment(\.scenePhase) private var scenePhase
    @FocusState private var focused: Bool
    /// False while a pushed screen covers this one; focus given then brings the keyboard back on Back.
    @State private var shown = false

    private var blocked: Bool { question?.blocking == true }
    private var images: [PickedImage] {
        get { model.pickedImages[draftKey] ?? [] }
        nonmutating set { model.pickedImages[draftKey] = newValue.isEmpty ? nil : newValue }
    }
    private var files: [PickedFile] {
        get { model.pickedFiles[draftKey] ?? [] }
        nonmutating set { model.pickedFiles[draftKey] = newValue.isEmpty ? nil : newValue }
    }
    private var typed: Bool { !blocked && (!draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty || !files.isEmpty || !quotes.isEmpty) }
    private var quotes: [Annotation] { model.quotes[draftKey] ?? [] }
    /// With words typed during a run, the right-most button queues them, so a thumb on its usual spot never stops the run.
    private var queueing: Bool { running && typed }
    private var canTalk: Bool { model.canDictate && !blocked }
    private var usage: MobileComposerUsage? { model.view.usage?.composer }
    /// Where the caret stands in the draft. The field traps on a place past the end, which one kept from a longer draft is.
    private var caret: Binding<TextSelection?> {
        Binding {
            if case .selection(let range)? = selection?.indices, range.upperBound > draft.endIndex { return nil }
            return selection
        } set: { selection = $0 }
    }
    /// The `/word` at the caret, when there is a menu to read.
    private var commandToken: SlashToken? {
        commandScope == nil ? nil : token { SlashCommands.token(in: draft, caret: $0) }
    }
    /// The `@word` at the caret, which names a thread.
    private var mentionToken: SlashToken? { token { Mentions.token(in: draft, caret: $0) } }
    private var mentions: [Mention] { Mentions.all(model.view.groups.flatMap(\.threads), except: draftKey) }

    private func token(_ read: (String.Index?) -> SlashToken?) -> SlashToken? {
        guard !blocked else { return nil }
        switch selection?.indices {
        case nil: return read(nil)
        case .selection(let range) where range.isEmpty: return read(range.lowerBound)
        default: return nil
        }
    }

    private func insert(_ word: String, at token: SlashToken) {
        let picked = SlashCommands.inserting(word, into: draft, at: token)
        draft = picked.draft
        selection = TextSelection(insertionPoint: picked.caret)
        commandsPicked += 1
    }

    var body: some View {
        let summary = model.catalog.summary(settings)
        VStack(spacing: 0) {
            if model.waiting > 0 {
                HStack(spacing: 6) {
                    Image(systemName: "icloud.slash")
                    Text("\(model.waiting) waiting · offline")
                    Spacer()
                }
                .font(.footnote)
                .foregroundStyle(palette.muted)
                .padding(.horizontal, 16)
                .padding(.bottom, 6)
                .accessibilityElement(children: .combine)
            }
            if let note = talkNote ?? fileNote {
                HStack(spacing: 6) {
                    Image(systemName: talkNote == nil ? "doc.badge.ellipsis" : "mic")
                    Text(note).lineLimit(2)
                    Spacer()
                    Button {
                        talkNote = nil
                        fileNote = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption.weight(.bold))
                            .frame(width: 44, height: 32)
                            .minimumTapTarget()
                    }
                    .buttonStyle(.target)
                    .accessibilityLabel("Dismiss")
                }
                .font(.footnote)
                .foregroundStyle(palette.muted)
                .padding(.leading, 16)
                .padding(.bottom, 2)
            }
            if let warning = usage?.warning {
                UsageWarningRow(warning: warning, onOpen: quick.onUsage) { model.send(.dismissUsageWarning(warning.key)) }
            }
            if let question, let onAnswer, let onDismiss {
                QuestionPromptView(question: question, refused: returned?.answer != nil ? returned?.id : nil, onSubmit: { onAnswer(question, $0) }, onDismiss: { onDismiss(question) })
                    .id("\(question.runId)|\(question.requestId)|\(question.questionId)")
                    .fitsShortScreens()
            }
            above
            if tray == nil, let commandToken, let commandScope, model.commands(for: commandScope)?.isEmpty != true {
                CommandPicker(commands: model.commands(for: commandScope), query: commandToken.query) { command in
                    insert("/\(command.name)", at: commandToken)
                }
                .transition(.move(edge: .bottom).combined(with: .opacity))
            } else if tray == nil, let mentionToken {
                let matches = Mentions.matching(mentions, mentionToken.query)
                if !matches.isEmpty {
                    MentionPicker(mentions: matches) { insert("@\($0.handle)", at: mentionToken) }
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            if let tray {
                Group {
                    switch tray {
                    case .attach:
                        AttachTray(canShoot: UIImagePickerController.isSourceTypeAvailable(.camera), onFiles: model.state.panels ? {
                            closeTray()
                            choosingFiles = true
                        } : nil, onLibrary: {
                            closeTray()
                            picking = true
                        }, onCamera: {
                            closeTray()
                            shooting = true
                        }, onPaste: {
                            closeTray()
                            for image in UIPasteboard.general.images ?? [] { add(image) }
                        }, onClose: closeTray)
                    case .settings:
                        SettingsTray(settings: settings, catalog: model.catalog, quick: quick, usage: usage, skills: commandScope.flatMap { model.commands(for: $0) }?.filter { $0.skill == true }, favorites: model.view.settings?.favorites, onSkill: { name, on in model.send(.setSkill(engine: settings.engine, name: name, on: on)) }, onFavorite: { model.send(.viewSetModelFavorite(engine: $0, model: $1, favorite: $2)) }, onClose: closeTray)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 8)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            } else {
                field(summary)
            }
        }
        .padding(.top, 6)
        .composerGround(palette)
        .sensoryFeedback(.impact(weight: .light), trigger: sent)
        .sensoryFeedback(.impact(weight: .medium), trigger: heard)
        .sensoryFeedback(.selection, trigger: talkCancelling)
        .sensoryFeedback(.selection, trigger: commandsPicked)
        .animation(.touch, value: commandToken == nil)
        .animation(.touch, value: mentionToken == nil)
        .onChange(of: commandToken == nil || !model.live ? nil : commandScope) { _, scope in
            if let scope { model.readCommands(for: scope) }
        }
        /// The tray lists the engine's skills, so they are read when it opens and again when the engine changes.
        .onChange(of: tray != .settings || settings.skills == nil || !model.live ? nil : commandScope) { _, scope in
            if let scope { model.readCommands(for: scope) }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { cancelTalk() }
        }
        .onChange(of: pressing) { _, held in
            guard !held else { return }
            /// A touch the system took away, such as by an alert, never ends, so the hold is dropped.
            Task { @MainActor in
                await Task.yield()
                if !talkEnded {
                    talkTouching = false
                    cancelTalk()
                }
            }
        }
        .photosPicker(isPresented: $picking, selection: $picked, maxSelectionCount: max(1, PickedImage.limit - images.count), matching: .images)
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            picked = []
            load(items)
        }
        .fileImporter(isPresented: $choosingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { load(urls) }
        }
        .fullScreenCover(item: $marking) { image in
            if let picture = image.picture {
                MarkupScreen(picture: picture) { marked in
                    marking = nil
                    guard let marked else { return }
                    Task {
                        guard let next = await PickedImage.make(from: marked, jpeg: model.state.lean), let at = images.firstIndex(where: { $0.id == image.id }) else { return }
                        images[at] = next
                    }
                }
            }
        }
        .fullScreenCover(isPresented: $shooting) {
            CameraPicker { data in
                shooting = false
                guard let data else { return }
                Task { if images.count < PickedImage.limit, let image = await PickedImage.make(from: data, jpeg: model.state.lean) { images.append(image) } }
            }
            .ignoresSafeArea()
        }
        .onAppear {
            shown = true
            draft = model.draft(for: draftKey)
        }
        .onChange(of: model.refilled?.id) { _, id in
            guard id != nil, let refilled = model.refilled, refilled.key == draftKey else { return }
            lastSent = nil
            draft = model.draft(for: draftKey)
            if refilled.focus, shown { focused = true }
        }
        .onDisappear {
            shown = false
            focused = false
            cancelTalk()
        }
        .onChange(of: draft) { old, text in
            if let lastSent, Date().timeIntervalSince(lastSent.at) < 3, text.trimmingCharacters(in: .whitespacesAndNewlines) == lastSent.text {
                self.lastSent = nil
                draft = ""
                return
            }
            if focused { dictation.record(from: old, to: text) }
            model.keepDraft(text, for: draftKey)
        }
        .onChange(of: returned) { _, next in
            guard let next, let text = next.text, next.id != given else { return }
            given = next.id
            lastSent = nil
            if draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { draft = text }
            giveBack(next.enclosed)
        }
    }

    /// The words, the pictures going with them, and the row of controls beneath.
    private func field(_ summary: (mode: String, model: String, effort: String?)) -> some View {
        VStack(spacing: 8) {
            if !images.isEmpty || !files.isEmpty || !quotes.isEmpty {
                AttachmentStrip(images: Binding { images } set: { images = $0 }, files: Binding { files } set: { files = $0 }, quotes: quotes, onUnquote: { model.unquote($0.id, in: draftKey) }, onMarkUp: { marking = $0 })
            }
            if !blocked {
                TextField("Ask \(model.catalog.engineLabel(settings.engine)) to work on anything", text: $draft, selection: caret, axis: .vertical)
                    .lineLimit(1...7)
                    .focused($focused)
                    .foregroundStyle(palette.ink)
                    .tint(palette.accent)
                    .textInputAutocapitalization(.sentences)
                    .accessibilityLabel("Message")
                    .onKeyPress(keys: [.return], phases: .down) { press in
                        guard press.modifiers.contains(.command) else { return .ignored }
                        send(onSend)
                        return .handled
                    }
            } else {
                Label("Answer the question above to continue", systemImage: "questionmark.circle")
                    .font(.body)
                    .foregroundStyle(palette.quiet)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityLabel("Answer the question to continue")
            }
            HStack(spacing: 8) {
                if talk.active {
                    TalkStrip(phase: talk, levels: recorder.levels, startedAt: recorder.startedAt, cancelling: talkCancelling, handsFree: talkHandsFree, held: talkHeld, onCancel: talk == .transcribing ? forgetWords : cancelTalk)
                }
                if !blocked && !talk.active {
                    Button {
                        focused = false
                        withAnimation(.glide) { tray = .attach }
                    } label: {
                        Image(systemName: "plus")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(palette.inkDim)
                            .frame(width: 34, height: 34)
                            .background(palette.raised, in: Circle())
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.press)
                    .disabled(images.count >= PickedImage.limit && files.count >= PickedFile.limit)
                    .accessibilityLabel(model.state.panels ? "Add pictures and files" : "Add pictures")
                }
                if !talk.active {
                Button {
                    focused = false
                    withAnimation(.glide) { tray = .settings }
                } label: {
                    settingsChip(summary)
                }
                .buttonStyle(.press)
                .accessibilityLabel("Thread settings: \([summary.mode, summary.model, summary.effort, usage.map { "plan \($0.share)% used" }].compactMap { $0 }.joined(separator: ", "))")
                Spacer(minLength: 0)
                }
                if canTalk || talk.active {
                    talkButton
                }
                if talkHandsFree {
                    Button { send(onSend) } label: {
                        Image(systemName: "arrow.up")
                            .font(.body.weight(.bold))
                            .foregroundStyle(palette.contrastInk)
                            .frame(width: 34, height: 34)
                            .background(palette.contrast, in: Circle())
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.target)
                    .accessibilityLabel("Send")
                    .accessibilityHint("Adds what you said and sends the message")
                } else if talk.active {
                    /// Holds Send's place, so the microphone stays under the finger.
                    Color.clear.frame(width: 44, height: 44)
                } else if queueing {
                    ViewThatFits(in: .horizontal) {
                        queueButtons(steerLabeled: true, queueLabeled: true)
                        queueButtons(steerLabeled: false, queueLabeled: true)
                        queueButtons(steerLabeled: false, queueLabeled: false)
                    }
                    .layoutPriority(1)
                } else if running, let onStop {
                    stopButton(onStop, aside: false)
                } else if !blocked {
                    Button { send(onSend) } label: {
                        Image(systemName: "arrow.up")
                            .font(.body.weight(.bold))
                            .foregroundStyle(typed ? palette.accentInk : palette.muted)
                            .frame(width: 34, height: 34)
                            .background(typed ? palette.accent : palette.raised, in: Circle())
                            .scaleEffect(typed ? 1 : 0.92)
                            .animation(.touch, value: typed)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.press)
                    .disabled(!typed)
                    .accessibilityLabel("Send")
                    .keyboardShortcut(.return, modifiers: .command)
                }
            }
        }
        .padding(.top, 14)
        .padding(.leading, 14)
        .padding(.trailing, 9)
        .padding(.bottom, 5)
        .background {
            Color.clear
                .contentShape(Rectangle())
                .onTapGesture { if !blocked && !talk.active { focused = true } }
                .accessibilityHidden(true)
        }
        .composerSurface(palette, focused: focused)
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .transition(.opacity)
    }

    /// The summary gives up its axis names, then its values, before the run's buttons give up any room.
    private func settingsChip(_ summary: (mode: String, model: String, effort: String?)) -> some View {
        ViewThatFits(in: .horizontal) {
            settingsSummary([summary.model, summary.effort, summary.mode].compactMap { $0 })
            settingsSummary([summary.model, summary.effort].compactMap { $0 })
            settingsSummary([summary.model])
            Group {
                if let usage {
                    UsageRing(share: usage.share, size: 16)
                } else {
                    Image(systemName: "slider.horizontal.3")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(palette.inkDim)
                }
            }
            .frame(width: 34, height: 34)
            .background(palette.raised, in: Circle())
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }

    /// The thread's model, effort and mode as one chip, dropping from the end when room runs out, behind the plan's ring.
    private func settingsSummary(_ values: [String]) -> some View {
        HStack(spacing: 5) {
            if let usage { UsageRing(share: usage.share).padding(.trailing, 1) }
            Text(values.joined(separator: " · ")).font(.footnote.weight(.semibold)).foregroundStyle(palette.inkDim)
            Image(systemName: "chevron.down").font(.caption2.weight(.bold)).foregroundStyle(palette.muted)
        }
        .lineLimit(1)
        .fixedSize()
        .padding(.leading, usage == nil ? 12 : 10)
        .padding(.trailing, 12)
        .frame(height: 34)
        .background(palette.raised, in: Capsule())
    }

    /// Stop, Steer and Queue while a run goes on. Steer, then Queue, drops its words before any leaves the row.
    private func queueButtons(steerLabeled: Bool, queueLabeled: Bool) -> some View {
        HStack(spacing: 2) {
            if let onStop { stopButton(onStop, aside: true) }
            if let onSteer {
                pill("Steer now", symbol: "bolt", primary: false, labeled: steerLabeled) { send(onSteer) }
                    .accessibilityHint("Sends it into the running turn")
            }
            pill("Queue", symbol: "arrow.turn.down.right", primary: true, labeled: queueLabeled) { send(onSend) }
                .accessibilityHint("Sends it when this run ends")
                .padding(.leading, queueLabeled ? 4 : 0)
        }
    }

    private func pill(_ label: String, symbol: String, primary: Bool, labeled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Group {
                if labeled {
                    Label(label, systemImage: symbol)
                        .font(.footnote.weight(.semibold))
                        .lineLimit(1)
                        .fixedSize()
                        .padding(.horizontal, 13)
                } else {
                    Image(systemName: symbol)
                        .font(.footnote.weight(.bold))
                        .frame(width: 34)
                }
            }
            .frame(height: 34)
            .foregroundStyle(primary ? palette.accentInk : palette.ink)
            .background(primary ? palette.accent : palette.raised, in: Capsule())
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.press)
        .accessibilityLabel(label)
    }

    private func stopButton(_ action: @escaping () -> Void, aside: Bool) -> some View {
        Button(action: action) {
            RoundedRectangle(cornerRadius: 2.5)
                .fill(aside ? palette.ink : palette.contrastInk)
                .frame(width: 11, height: 11)
                .frame(width: 34, height: 34)
                .background(aside ? palette.raised : palette.contrast, in: Circle())
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.press)
        .accessibilityLabel("Stop this run")
    }

    /// The microphone: held, it listens; letting go writes what was heard into the draft for Send to
    /// send like typing, and sliding up to the mark above it cancels. A tap keeps it listening
    /// hands-free, and the next press adds the words.
    private var talkButton: some View {
        let lit = talk == .listening || talk == .starting
        let hearing = talk == .listening && !talkCancelling && !talkHandsFree
        return ZStack {
            if hearing { TalkHalo(level: recorder.levels.last ?? 0).transition(.opacity) }
            Circle()
                .fill(talkCancelling ? palette.dangerSurface : lit ? palette.accent : palette.raised)
                .overlay { if talkCancelling { Circle().strokeBorder(palette.danger.opacity(0.4), lineWidth: 1) } }
                .frame(width: 34, height: 34)
                .scaleEffect(hearing ? 1.12 : 1)
            if talk == .transcribing {
                Spinner(size: 20, color: palette.inkDim)
            } else {
                Image(systemName: talkCancelling ? "xmark" : talkHandsFree ? "checkmark" : "mic.fill")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(talkCancelling ? palette.danger : lit ? palette.accentInk : palette.inkDim)
                    .contentTransition(.symbolEffect(.replace))
            }
        }
        .animation(.touch, value: talk)
        .animation(.touch, value: talkHandsFree)
        .frame(width: 44, height: 44)
        .contentShape(Rectangle())
        .overlay(alignment: .top) {
            if talk == .listening && talkHeld && !talkHandsFree {
                TalkCancelTarget(armed: talkCancelling)
                    .offset(y: -TalkPhase.cancelDistance - 18)
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
        }
        .zIndex(1)
        .gesture(
            DragGesture(minimumDistance: 0)
                .updating($pressing) { _, state, _ in state = true }
                .onChanged { value in pressMoved(value.translation.height, at: value.time) }
                .onEnded { value in pressEnded(value.translation.height, at: value.time) }
        )
        .disabled(talk == .transcribing)
        .accessibilityElement()
        .accessibilityLabel(talkHandsFree ? "Add the words" : "Dictate")
        .accessibilityHint(talkHandsFree ? "Adds what you said to your message" : "Hold, speak, and let go to add the words to your message, or tap to talk hands-free")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { talkHandsFree ? finishHandsFree() : tapToTalk() }
    }

    /// `at` is when the touch happened, so a tap reads as one however long the main thread took to hear it.
    private func pressMoved(_ rise: CGFloat, at time: Date) {
        if !talkTouching {
            talkTouching = true
            talkEnded = false
            if talkHandsFree { return finishHandsFree() }
            guard talk == .idle else { return }
            talkReleased = false
            talkCancelling = false
            talkHeld = false
            pressedAt = time
            startTalking()
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(TalkPhase.tapSeconds))
                if talkTouching, !talkHandsFree, talk == .starting || talk == .listening {
                    withAnimation(.touch) { talkHeld = true }
                }
            }
            return
        }
        guard !talkHandsFree, talk == .starting || talk == .listening else { return }
        let cancelling = rise < -TalkPhase.cancelDistance
        if cancelling != talkCancelling { talkCancelling = cancelling }
    }

    private func pressEnded(_ rise: CGFloat, at time: Date) {
        talkEnded = true
        talkTouching = false
        guard !talkHandsFree, talk == .starting || talk == .listening else { return }
        if rise < -TalkPhase.cancelDistance { return cancelTalk() }
        if time.timeIntervalSince(pressedAt) < TalkPhase.tapSeconds {
            unanimated {
                talkCancelling = false
                talkHandsFree = true
            }
            return
        }
        if talk == .starting { talkReleased = true } else { finishTalking() }
    }

    /// VoiceOver's activation: one action starts hands-free listening.
    private func tapToTalk() {
        guard talk == .idle else { return }
        talkReleased = false
        talkCancelling = false
        startTalking()
        if talk == .starting { unanimated { talkHandsFree = true } }
    }

    /// The press that ends hands-free listening, adding the words. Then sends them too when given how.
    private func finishHandsFree(then how: ((String, Enclosed) -> Void)? = nil) {
        unanimated {
            talkHandsFree = false
            if talk == .starting { talkReleased = true } else if talk == .listening { finishTalking(then: how) }
        }
    }

    /// The microphone lights, and the hands-free checkmark comes and goes, without animating.
    private func unanimated(_ body: () -> Void) {
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction, body)
    }

    private func startTalking() {
        talkNote = nil
        /// The first hold only asks, since the alert takes the finger; the next hold listens.
        guard AVAudioApplication.shared.recordPermission != .undetermined else {
            Task { @MainActor in
                if await AVAudioApplication.requestRecordPermission() { talkNote = "Now hold to talk, or tap for hands-free." }
            }
            return
        }
        unanimated { talk = .starting }
        Dictation.finish()
        model.prepareDictation()
        Task { @MainActor in
            do {
                try await recorder.start()
            } catch is CancellationError {
                return
            } catch {
                talk = .idle
                talkNote = error.localizedDescription
                return
            }
            guard talk == .starting else { return recorder.cancel() }
            talk = .listening
            heard += 1
            if talkReleased { talkCancelling ? cancelTalk() : finishTalking() }
        }
    }

    /// Drops a recording still being heard. One already being written down keeps its words.
    private func cancelTalk() {
        if talkHandsFree { return unanimated { talkHandsFree = false; cancelTalk() } }
        guard talk == .starting || talk == .listening else { return }
        if talk == .listening { recorder.cancel() }
        talk = .idle
        talkCancelling = false
    }

    /// Stops waiting for the words being written down, and drops them when they arrive.
    private func forgetWords() {
        guard talk == .transcribing else { return }
        talkRound += 1
        talk = .idle
    }

    /// The computer writes down what was heard, and the words follow whatever was typed, to be sent with
    /// it. They are kept with the draft the hold began on, even if its thread is left before they arrive;
    /// `how` sends them once they land in the draft still on screen.
    private func finishTalking(then how: ((String, Enclosed) -> Void)? = nil) {
        talkCancelling = false
        talkHandsFree = false
        guard recorder.recording else { talk = .idle; return }
        talk = .transcribing
        talkRound += 1
        let round = talkRound
        let key = draftKey
        Task { @MainActor in
            do {
                guard let wav = await recorder.stop() else {
                    if round == talkRound { talk = .idle }
                    return
                }
                guard round == talkRound else { return }
                let words = try await model.transcribe(wav).trimmingCharacters(in: .whitespacesAndNewlines)
                guard round == talkRound else { return }
                talk = .idle
                guard !words.isEmpty else {
                    talkNote = "Didn't catch anything."
                    return
                }
                model.addSpokenWords(words, to: key)
                guard let how, key == draftKey else { return }
                draft = model.draft(for: key)
                commit(how)
            } catch {
                guard round == talkRound else { return }
                talk = .idle
                talkNote = error.localizedDescription
            }
        }
    }

    /// Sends what is typed. Dictation still running stops first, and its last words go with the message.
    private func send(_ how: @escaping (String, Enclosed) -> Void) {
        if talkHandsFree { return finishHandsFree(then: how) }
        guard !finishing else { return }
        guard focused else { return commit(how) }
        Dictation.finish()
        guard dictation.recent() else { return commit(how) }
        finishing = true
        Task { @MainActor in
            var last = draft
            var quiet = 0
            for _ in 0..<15 where quiet < 4 {
                try? await Task.sleep(for: .milliseconds(100))
                quiet = draft == last ? quiet + 1 : 0
                last = draft
            }
            finishing = false
            commit(how)
        }
    }

    private func closeTray() {
        withAnimation(.glide) { tray = nil }
    }

    private func load(_ items: [PhotosPickerItem]) {
        Task {
            for item in items {
                guard images.count < PickedImage.limit, let data = try? await item.loadTransferable(type: Data.self), let image = await PickedImage.make(from: data, jpeg: model.state.lean) else { continue }
                images.append(image)
            }
        }
    }

    private func add(_ image: UIImage) {
        Task {
            guard images.count < PickedImage.limit, let picked = await PickedImage.make(from: image, jpeg: model.state.lean) else { return }
            images.append(picked)
        }
    }

    /// A picture goes as one, which the engine sees; anything else goes as a file it can open.
    private func load(_ urls: [URL]) {
        Task {
            for url in urls {
                do {
                    let data = try await Task.detached(priority: .userInitiated) { try PickedFile.read(url) }.value
                    if images.count < PickedImage.limit, UTType(filenameExtension: url.pathExtension)?.conforms(to: .image) == true, let image = await PickedImage.make(from: data, jpeg: model.state.lean) {
                        images.append(image)
                    } else if files.count < PickedFile.limit {
                        files.append(PickedFile(name: url.lastPathComponent, data: data.base64EncodedString()))
                    }
                } catch {
                    fileNote = error.localizedDescription
                }
            }
        }
    }

    /// Puts back what a send the computer turned down was carrying.
    private func giveBack(_ enclosed: Enclosed) {
        guard images.isEmpty, files.isEmpty, quotes.isEmpty else { return }
        files = enclosed.files.map { PickedFile(name: $0.name, data: $0.data) }
        for quote in enclosed.quotes { model.quote(quote, in: draftKey) }
        for source in enclosed.pictures {
            guard let comma = source.firstIndex(of: ","), let image = Data(base64Encoded: String(source[source.index(after: comma)...])).flatMap(UIImage.init(data:)) else { continue }
            add(image)
        }
    }

    private func commit(_ how: (String, Enclosed) -> Void) {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let enclosed = Enclosed(pictures: images.map(\.source), files: files.map { OutgoingFile(name: $0.name, data: $0.data) }, quotes: quotes)
        guard !text.isEmpty || !enclosed.isEmpty else { return }
        let words = text.contains("@") ? Mentions.expand(text, mentions) : text
        draft = ""
        model.keepDraft("", for: draftKey)
        lastSent = text.isEmpty ? nil : (text, Date())
        images = []
        files = []
        for quote in quotes { model.unquote(quote.id, in: draftKey) }
        dictation.reset()
        sent += 1
        how(words, enclosed)
    }
}

extension ComposerView where Above == EmptyView {
    init(model: PhoneModel, draftKey: String, running: Bool, settings: MobileThreadSettings, question: PendingQuestion?, returned: ComposerReturned?, onSend: @escaping (String, Enclosed) -> Void, onSteer: ((String, Enclosed) -> Void)?, onStop: (() -> Void)?, onAnswer: ((PendingQuestion, String) -> Void)?, onDismiss: ((PendingQuestion) -> Void)?, quick: QuickSettings, commandScope: PhoneModel.CommandScope?) {
        self.init(model: model, draftKey: draftKey, running: running, settings: settings, question: question, returned: returned, onSend: onSend, onSteer: onSteer, onStop: onStop, onAnswer: onAnswer, onDismiss: onDismiss, quick: quick, commandScope: commandScope) { EmptyView() }
    }
}

/// What the settings tray changes.
struct QuickSettings {
    /// A thread keeps its engine; a draft may pick any.
    var locked: Bool
    var onPolicy: (String) -> Void
    var onModel: (String, String) -> Void
    var onEffort: (String, String) -> Void
    var onFastMode: (Bool) -> Void
    /// Opens the plan's limits.
    var onUsage: (() -> Void)? = nil
}

enum ComposerTray {
    case attach, settings
}

/// A tray's card: a grabber over its content. A tap on the grabber or a swipe down closes it; the card follows the finger and leaves from where it was let go.
struct TrayFrame<Content: View>: View {
    var onClose: () -> Void
    @ViewBuilder var content: Content
    @Environment(\.palette) private var palette
    @State private var drag: CGFloat = 0

    var body: some View {
        VStack(spacing: 0) {
            Capsule()
                .fill(palette.lineStrong)
                .frame(width: 36, height: 5)
                .frame(maxWidth: .infinity, minHeight: 22)
                .contentShape(Rectangle())
                .onTapGesture(perform: onClose)
                .accessibilityLabel("Close")
                .accessibilityAddTraits(.isButton)
            content.padding(.bottom, 6)
        }
        .composerSurface(palette, focused: true)
        .offset(y: drag)
        .gesture(
            DragGesture(minimumDistance: 8)
                .onChanged { value in drag = max(0, value.translation.height) }
                .onEnded { value in
                    if value.translation.height > 60 || value.predictedEndTranslation.height > 160 {
                        onClose()
                    } else {
                        withAnimation(.glide) { drag = 0 }
                    }
                }
        )
    }
}

/// Stands in for the composer while the thread's settings change; each pick applies at once.
struct SettingsTray: View {
    var settings: MobileThreadSettings
    var catalog: EngineCatalog
    var quick: QuickSettings
    var usage: MobileComposerUsage?
    /// The engine's skills in this checkout, or nil while they are being read.
    var skills: [SlashCommand]?
    /// The pinned models, or nil on a computer that keeps none a phone can change.
    var favorites: [EngineModel]?
    var onSkill: (String, Bool) -> Void
    var onFavorite: (String, String, Bool) -> Void
    var onClose: () -> Void
    @Environment(\.palette) private var palette
    @State private var page: Page?
    @State private var skillQuery = ""
    @FocusState private var searchingSkills: Bool

    private enum Page {
        case effort, mode, skills
    }

    /// Mirrors the computer's own limit on skills per engine.
    private static let maxSkills = 12
    /// Lists past this many skills get a search field, as on the computer.
    private static let searchSkillsFrom = 8

    /// One choice on a page: its name, what it means, and its id.
    private struct Choice: Identifiable {
        var id: String
        var label: String
        var detail: String?
    }

    var body: some View {
        TrayFrame(onClose: onClose) {
            ZStack(alignment: .top) {
                switch page {
                case nil:
                    home.transition(.move(edge: .leading).combined(with: .opacity))
                case .effort:
                    let efforts = self.efforts
                    choices("Effort", efforts.map { Choice(id: $0.id, label: $0.label, detail: $0.description) }, selected: chosenEffort) { quick.onEffort(settings.engine, $0) }
                        .transition(.move(edge: .trailing).combined(with: .opacity))
                case .mode:
                    choices("Mode", catalog.policies(settings.engine).map { Choice(id: $0.id, label: $0.label, detail: $0.description) }, selected: settings.policy) { quick.onPolicy($0) }
                        .transition(.move(edge: .trailing).combined(with: .opacity))
                case .skills:
                    skillsPage.transition(.move(edge: .trailing).combined(with: .opacity))
                }
            }
            .clipped()
            .animation(.glide, value: settings)
        }
    }

    private var known: Bool { catalog.knows(settings.engine) }

    private var efforts: [MobileEffortTerm] {
        guard known, let model = settings.model else { return [] }
        return catalog.efforts(settings.engine, model: model, coordinating: settings.coordinating == true)
    }

    private var chosenEffort: String? {
        settings.model.map { catalog.effortForModel(settings.engine, model: $0, effort: settings.effort, coordinating: settings.coordinating == true) }
    }

    private var home: some View {
        let headings = catalog.library(engine: settings.engine, locked: quick.locked).filter { !$0.locked && !$0.models.isEmpty }
        let efforts = self.efforts
        return VStack(spacing: 0) {
            if headings.reduce(0, { $0 + $1.models.count }) > 6 {
                ScrollView { models(headings) }
                    .frame(height: 340)
                    .mask(LinearGradient(stops: [.init(color: .black, location: 0.9), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom))
            } else {
                models(headings)
            }
            palette.line.frame(height: 0.5).padding(.horizontal, 14).padding(.bottom, Space.xs)
            if !efforts.isEmpty, let chosenEffort {
                link("Effort", symbol: "gauge.with.dots.needle.50percent", value: efforts.first { $0.id == chosenEffort }?.label ?? chosenEffort, to: .effort)
            }
            if known {
                if !efforts.isEmpty { divider }
                link("Mode", symbol: "hand.raised", value: catalog.policyLabel(settings.policy), to: .mode)
            }
            if let on = settings.skills {
                divider
                link("Skills", symbol: "sparkles", value: on.isEmpty ? "None" : on.joined(separator: ", "), to: .skills)
            }
            if catalog.fastMode(settings.engine) {
                divider
                Toggle(isOn: Binding(get: { settings.fastMode == true }, set: quick.onFastMode)) {
                    rowLabel("Fast Mode", symbol: "hare")
                }
                .tint(palette.accent)
                .padding(.horizontal, 14)
                .frame(minHeight: 50)
            }
            if let usage, let onUsage = quick.onUsage {
                divider
                Button(action: onUsage) {
                    HStack(spacing: 8) {
                        rowLabel("Usage", symbol: usage.symbol)
                        Spacer(minLength: 8)
                        Text(usage.summary).font(.subheadline).foregroundStyle(palette.muted).lineLimit(1)
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(palette.quiet)
                    }
                    .padding(.horizontal, 14)
                    .frame(minHeight: 50)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.target)
            }
        }
    }

    private var divider: some View {
        palette.line.frame(height: 0.5).padding(.leading, 48).padding(.trailing, 14)
    }

    private func rowLabel(_ title: String, symbol: String) -> some View {
        Label {
            Text(title).font(.body).foregroundStyle(palette.ink)
        } icon: {
            Image(systemName: symbol).foregroundStyle(palette.inkDim).frame(width: 22)
        }
    }

    /// A setting's name and value, opening its choices on a page of their own.
    private func link(_ title: String, symbol: String, value: String, to target: Page) -> some View {
        Button {
            withAnimation(.glide) { page = target }
        } label: {
            HStack(spacing: 8) {
                rowLabel(title, symbol: symbol)
                Spacer(minLength: 8)
                Text(value).font(.body).foregroundStyle(palette.muted).lineLimit(1)
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(palette.quiet)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 50)
            .contentShape(Rectangle())
        }
        .buttonStyle(.target)
        .accessibilityLabel("\(title), \(value)")
    }

    /// The engine's skills, those on first in the order they were turned on; one on that the engine no longer has stays so it can be turned off.
    private var skillRows: [(name: String, detail: String?, on: Bool)] {
        let on = settings.skills ?? []
        let offered = skills ?? []
        let missing = "Not installed for \(catalog.engineLabel(settings.engine))"
        return on.map { name in (name, offered.first { $0.name == name }.map(\.summary) ?? (skills == nil ? nil : missing), true) }
            + offered.filter { !on.contains($0.name) }.map { ($0.name, $0.summary, false) }
    }

    /// Each skill turns on or off at once and the page stays, so several can be picked in a row.
    private var skillsPage: some View {
        let all = skillRows
        let needle = skillQuery.trimmingCharacters(in: .whitespaces).lowercased()
        let rows = needle.isEmpty ? all : all.filter { $0.name.lowercased().contains(needle) }
        let full = (settings.skills?.count ?? 0) >= Self.maxSkills
        return VStack(alignment: .leading, spacing: 0) {
            header("Skills")
            Text("Sent with every \(catalog.engineLabel(settings.engine)) message")
                .font(.footnote)
                .foregroundStyle(palette.muted)
                .frame(maxWidth: .infinity)
                .padding(.bottom, 4)
            if all.count > Self.searchSkillsFrom {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").foregroundStyle(palette.quiet)
                    TextField("Search skills", text: $skillQuery)
                        .focused($searchingSkills)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.done)
                        .foregroundStyle(palette.ink)
                        .tint(palette.accent)
                    if !skillQuery.isEmpty {
                        Button { skillQuery = "" } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(palette.quiet)
                                .minimumTapTarget()
                        }
                        .buttonStyle(.target)
                        .accessibilityLabel("Clear search")
                    }
                }
                .font(.subheadline)
                .padding(.horizontal, 12)
                .frame(height: 40)
                .background(palette.raised, in: RoundedRectangle(cornerRadius: Radius.row, style: .continuous))
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
            }
            if all.count > 6 {
                ScrollView { skillList(rows, full: full, searched: !needle.isEmpty) }
                    .scrollDismissesKeyboard(.immediately)
                    .frame(height: searchingSkills ? 220 : 340)
                    .mask(LinearGradient(stops: [.init(color: .black, location: 0.9), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom))
            } else {
                skillList(rows, full: full, searched: !needle.isEmpty)
            }
        }
        .animation(.glide, value: searchingSkills)
        .onDisappear { skillQuery = "" }
    }

    private func skillList(_ rows: [(name: String, detail: String?, on: Bool)], full: Bool, searched: Bool) -> some View {
        VStack(spacing: 0) {
            ForEach(rows, id: \.name) { row in
                option(row.name, detail: row.detail, selected: row.on) { onSkill(row.name, !row.on) }
                    .disabled(!row.on && full)
                    .opacity(!row.on && full ? 0.45 : 1)
            }
            if skills == nil {
                ProgressView().frame(maxWidth: .infinity, minHeight: 50)
            } else if rows.isEmpty && searched {
                Text("No matches")
                    .font(.subheadline)
                    .foregroundStyle(palette.muted)
                    .frame(maxWidth: .infinity, minHeight: 50)
            } else if rows.isEmpty {
                Text("No skills installed for \(catalog.engineLabel(settings.engine))")
                    .font(.subheadline)
                    .foregroundStyle(palette.muted)
                    .frame(maxWidth: .infinity, minHeight: 50)
            }
        }
    }

    /// A page's title over a way back.
    private func header(_ title: String) -> some View {
        ZStack {
            Text(title).font(.headline).foregroundStyle(palette.ink)
            HStack {
                Button {
                    withAnimation(.glide) { page = nil }
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(palette.inkDim)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.target)
                .accessibilityLabel("Back")
                Spacer()
            }
        }
        .padding(.horizontal, 4)
    }

    /// One setting's choices; a pick applies and goes back.
    private func choices(_ title: String, _ items: [Choice], selected: String?, pick: @escaping (String) -> Void) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            header(title)
            ForEach(items) { item in
                option(item.label, detail: item.detail, selected: item.id == selected) {
                    pick(item.id)
                    withAnimation(.glide) { page = nil }
                }
            }
        }
    }

    /// A row naming one choice and what it is for, checked when chosen.
    private func option(_ label: String, detail: String?, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(label).font(.body.weight(.medium)).foregroundStyle(palette.ink)
                    if let detail, !detail.isEmpty {
                        Text(detail).font(.footnote).foregroundStyle(palette.muted).lineLimit(2)
                    }
                }
                Spacer(minLength: 8)
                Image(systemName: "checkmark")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(palette.accent)
                    .opacity(selected ? 1 : 0)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .frame(minHeight: 50)
            .contentShape(Rectangle())
        }
        .buttonStyle(.target)
        .accessibilityAddTraits(selected ? [.isSelected] : [])
    }

    /// The models to choose from, each with what it is for; one tap picks it, and its star keeps it on top.
    private func models(_ headings: [ModelHeading]) -> some View {
        let pinned = EngineCatalog.favorites(favorites ?? [], in: headings)
        return VStack(alignment: .leading, spacing: 0) {
            if !pinned.isEmpty {
                heading("Favorites")
                ForEach(pinned, id: \.spec.id) { row($0.engine, $0.spec, pinned: true) }
            }
            ForEach(headings, id: \.key) { group in
                let rest = group.models.filter { spec in !pinned.contains { $0.engine == group.engine && $0.spec.id == spec.id } }
                if !rest.isEmpty {
                    if headings.count > 1 || !pinned.isEmpty { heading(group.label) }
                    ForEach(rest, id: \.id) { row(group.engine, $0, pinned: false) }
                }
            }
        }
        .padding(.bottom, 4)
        .animation(.glide, value: favorites)
    }

    private func heading(_ label: String) -> some View {
        SectionLabel(label).padding(.horizontal, 14).padding(.top, 8).padding(.bottom, 2)
    }

    private func row(_ engine: String, _ spec: ModelSpec, pinned: Bool) -> some View {
        HStack(spacing: 0) {
            option(spec.label, detail: spec.description, selected: engine == settings.engine && spec.id == settings.model) { quick.onModel(engine, spec.id) }
            if favorites != nil { FavoriteStar(label: spec.label, on: pinned) { onFavorite(engine, spec.id, !pinned) } }
        }
    }
}

/// Keeps a model under Favorites, or takes it out.
struct FavoriteStar: View {
    var label: String
    var on: Bool
    var action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: action) {
            Image(systemName: on ? "star.fill" : "star")
                .font(.subheadline)
                .foregroundStyle(on ? palette.accent : palette.quiet)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.target)
        .accessibilityLabel(on ? "Remove \(label) from Favorites" : "Add \(label) to Favorites")
    }
}

/// A question the agent asked: pick an option, type an answer, or dismiss it. Typing stays local until sent.
struct QuestionPromptView: View {
    var question: PendingQuestion
    var refused: String?
    var onSubmit: (String) -> Void
    var onDismiss: () -> Void
    @Environment(\.palette) private var palette
    @State private var answer: String
    @State private var typed = false
    @State private var submitting = false
    @State private var dismissing = false
    @State private var released: String?

    init(question: PendingQuestion, refused: String?, onSubmit: @escaping (String) -> Void, onDismiss: @escaping () -> Void) {
        self.question = question
        self.refused = refused
        self.onSubmit = onSubmit
        self.onDismiss = onDismiss
        _answer = State(initialValue: question.answer ?? "")
        _released = State(initialValue: refused)
    }

    private var chosen: String? {
        !typed && question.options.contains(where: { $0.label == answer }) ? answer : nil
    }

    private var unavailable: Bool { submitting || dismissing || question.submitting == true }

    var body: some View {
        let empty = answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let sending = unavailable && !dismissing
        VStack(alignment: .leading, spacing: Space.m) {
            HStack(alignment: .top, spacing: 0) {
                CardHead(symbol: "questionmark.bubble.fill", caption: (question.header.isEmpty ? "Question" : question.header) + (question.blocking ? " · Waiting for you" : " · Still working"), title: question.question)
                Button {
                    guard !unavailable else { return }
                    dismissing = true
                    onDismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(palette.muted)
                        .frame(width: 44, height: 32)
                        .minimumTapTarget()
                }
                .buttonStyle(.target)
                .disabled(unavailable)
                .accessibilityLabel("Dismiss question")
            }
            if !question.options.isEmpty {
                VStack(spacing: 0) {
                    ForEach(Array(question.options.enumerated()), id: \.offset) { index, option in
                        if index > 0 { palette.line.frame(height: 0.5).padding(.leading, 14) }
                        Button {
                            typed = false
                            answer = option.label
                        } label: {
                            HStack(spacing: 12) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(option.label).font(.subheadline.weight(.semibold)).foregroundStyle(chosen == option.label ? palette.accent : palette.ink)
                                    if !option.description.isEmpty { Text(option.description).font(.footnote).foregroundStyle(palette.muted) }
                                }
                                Spacer(minLength: 0)
                                Image(systemName: "checkmark")
                                    .font(.body.weight(.semibold))
                                    .foregroundStyle(palette.accent)
                                    .opacity(chosen == option.label ? 1 : 0)
                                    .accessibilityHidden(true)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            .frame(minHeight: 48)
                            .background(chosen == option.label ? palette.accentChip : Color.clear)
                            .contentShape(Rectangle())
                            .animation(.touch, value: chosen)
                        }
                        .buttonStyle(.target)
                        .disabled(unavailable)
                        .accessibilityAddTraits(chosen == option.label ? [.isSelected] : [])
                    }
                }
                .background(palette.raised)
                .clipShape(RoundedRectangle(cornerRadius: Radius.row, style: .continuous))
            }
            TextField(question.options.isEmpty ? "Type your answer…" : "Or type your own answer…", text: Binding(get: { chosen == nil ? answer : "" }, set: { value in
                typed = true
                answer = value
            }), axis: .vertical)
            .lineLimit(1...4)
            .font(.subheadline)
            .padding(.horizontal, 14)
            .padding(.vertical, 13)
            .background(palette.raised, in: RoundedRectangle(cornerRadius: Radius.row, style: .continuous))
            .disabled(unavailable)
            .accessibilityLabel("Your answer")
            Button {
                let text = answer.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty, !unavailable else { return }
                submitting = true
                onSubmit(text)
            } label: {
                ActionLabel(title: sending ? "Sending…" : "Send Answer", busy: sending, enabled: !empty || sending)
            }
            .buttonStyle(.press)
            .disabled(unavailable || empty)
        }
        .modifier(CardFrame())
        .padding(.bottom, Space.s)
        .onChange(of: refused) { _, next in
            if let next, next != released {
                released = next
                submitting = false
                dismissing = false
            }
        }
    }
}

extension View {
    /// The composer's own field: Liquid Glass on iOS 26, so the transcript reads through it as it scrolls beneath.
    @ViewBuilder func composerSurface(_ palette: Palette, focused: Bool) -> some View {
        let shape = RoundedRectangle(cornerRadius: Radius.field, style: .continuous)
        if #available(iOS 26, *) {
            glassEffect(.regular.tint(palette.surface.opacity(0.55)).interactive(), in: shape)
        } else {
            background(palette.surface, in: shape)
                .overlay(shape.strokeBorder(focused ? palette.lineStrong : palette.lineSoft))
                .shadow(color: .black.opacity(palette.dark ? 0.3 : 0.06), radius: 12, y: 4)
        }
    }

    /// A bar along the bottom that content scrolls beneath, with the system's edge effect on iOS 26.
    @ViewBuilder func bottomBar<Bar: View>(@ViewBuilder _ bar: () -> Bar) -> some View {
        if #available(iOS 26, *) {
            safeAreaBar(edge: .bottom, spacing: 0, content: bar)
        } else {
            safeAreaInset(edge: .bottom, spacing: 0, content: bar)
        }
    }

    /// What lies behind the composer: nothing on iOS 26, where the transcript scrolls under it, else the page.
    @ViewBuilder func composerGround(_ palette: Palette) -> some View {
        if #available(iOS 26, *) {
            self
        } else {
            background(palette.canvas)
        }
    }
}

/// On a screen too short for a whole card, such as a phone in landscape, the card scrolls inside a capped height so the transcript and bar stay reachable. The card keeps one structure either way, so turning the phone keeps what it holds.
private struct ShortScreenFit: ViewModifier {
    @Environment(\.verticalSizeClass) private var sizeClass

    func body(content: Content) -> some View {
        ScrollView { content }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: sizeClass == .compact ? 170 : nil)
            .fixedSize(horizontal: false, vertical: sizeClass != .compact)
    }
}

extension View {
    func fitsShortScreens() -> some View { modifier(ShortScreenFit()) }
}

/// The system's dictation in the field that is typing.
@MainActor
private enum Dictation {
    fileprivate static weak var responder: UIResponder?

    /// Stops any dictation by handing focus away and straight back, so the keyboard stays up.
    static func finish() {
        responder = nil
        UIApplication.shared.sendAction(#selector(UIResponder.reportFirstResponder(_:)), to: nil, from: nil, for: nil)
        guard let field = responder else { return }
        field.resignFirstResponder()
        field.becomeFirstResponder()
    }
}

private extension UIResponder {
    @objc func reportFirstResponder(_ sender: Any?) {
        Dictation.responder = self
    }
}
