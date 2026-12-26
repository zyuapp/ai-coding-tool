import SwiftUI
import UIKit

/// Holds the keyboard for a screen that types into something on the computer, such as a shell. What is
/// typed leaves at once, so the field itself stays empty; words still being composed wait until they are chosen.
struct KeyField: UIViewRepresentable {
    @Binding var active: Bool
    var onText: (String) -> Void
    var onPaste: (String) -> Void
    var onKey: (SpecialKey) -> Void
    /// A character typed with Control held on a keyboard that has one.
    var onControl: ((Character) -> Void)?

    func makeUIView(context: Context) -> Field {
        let field = Field()
        field.autocorrectionType = .no
        field.autocapitalizationType = .none
        field.spellCheckingType = .no
        field.smartQuotesType = .no
        field.smartDashesType = .no
        field.smartInsertDeleteType = .no
        field.inlinePredictionType = .no
        field.tintColor = .clear
        field.textColor = .clear
        field.accessibilityElementsHidden = true
        field.delegate = context.coordinator
        field.addTarget(context.coordinator, action: #selector(Coordinator.changed(_:)), for: .editingChanged)
        return field
    }

    func updateUIView(_ field: Field, context: Context) {
        context.coordinator.view = self
        field.view = self
        if active, !field.isFirstResponder {
            Task { @MainActor in if context.coordinator.view.active { field.becomeFirstResponder() } }
        } else if !active, field.isFirstResponder {
            Task { @MainActor in if !context.coordinator.view.active { field.resignFirstResponder() } }
        }
    }

    static func dismantleUIView(_ field: Field, coordinator: Coordinator) { field.resignFirstResponder() }

    func makeCoordinator() -> Coordinator { Coordinator(view: self) }

    @MainActor
    final class Coordinator: NSObject, UITextFieldDelegate {
        var view: KeyField
        init(view: KeyField) { self.view = view }

        @objc func changed(_ field: UITextField) {
            guard field.markedTextRange == nil, let text = field.text, !text.isEmpty else { return }
            field.text = ""
            view.onText(text)
        }

        func textFieldShouldReturn(_ field: UITextField) -> Bool {
            view.onKey(.enter)
            return false
        }

        func textFieldDidBeginEditing(_ field: UITextField) { if !view.active { view.active = true } }
        func textFieldDidEndEditing(_ field: UITextField) { if view.active { view.active = false } }
    }

    final class Field: UITextField {
        var view: KeyField?

        /// Always, so a held delete key keeps repeating.
        override var hasText: Bool { true }

        override func deleteBackward() {
            if markedTextRange != nil { super.deleteBackward() } else { view?.onKey(.backspace) }
        }

        override func paste(_ sender: Any?) {
            if let text = UIPasteboard.general.string, !text.isEmpty { view?.onPaste(text) }
        }

        private static let keys: [UIKeyboardHIDUsage: SpecialKey] = [
            .keyboardEscape: .escape, .keyboardTab: .tab, .keyboardUpArrow: .up, .keyboardDownArrow: .down, .keyboardLeftArrow: .left,
            .keyboardRightArrow: .right, .keyboardHome: .home, .keyboardEnd: .end, .keyboardPageUp: .pageUp, .keyboardPageDown: .pageDown,
        ]

        override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            guard markedTextRange == nil, let view, let key = presses.first?.key, !key.modifierFlags.contains(.command) else { return super.pressesBegan(presses, with: event) }
            if let special = Self.keys[key.keyCode] { return view.onKey(special == .tab && key.modifierFlags.contains(.shift) ? .backTab : special) }
            if key.modifierFlags.contains(.control), let onControl = view.onControl, let character = key.charactersIgnoringModifiers.first { return onControl(character) }
            super.pressesBegan(presses, with: event)
        }
    }
}

/// Gathers what is typed for a moment, so a quick typist sends a few messages rather than one for every key.
@MainActor
final class Typist {
    static let pause: Duration = .milliseconds(40)
    /// The most one message carries.
    let limit: Int
    var send: (String) -> Void = { _ in }
    private var text = ""
    private var flushing: Task<Void, Never>?

    init(limit: Int) { self.limit = limit }

    func type(_ more: String) {
        text += more
        guard flushing == nil else { return }
        flushing = Task { [weak self] in
            try? await Task.sleep(for: Self.pause)
            if !Task.isCancelled { self?.flush() }
        }
    }

    /// Sends what is waiting now, so a key that is no character lands after the ones typed before it.
    func flush() {
        flushing?.cancel()
        flushing = nil
        var rest = text[...]
        text = ""
        while !rest.isEmpty {
            send(String(rest.prefix(limit)))
            rest = rest.dropFirst(limit)
        }
    }
}

/// The keys a phone's keyboard lacks, in a row above it, with the button that brings the keyboard up or puts it away.
struct KeyBar: View {
    enum Key: Hashable {
        case special(SpecialKey, label: String, symbol: String? = nil)
        case text(String)
        /// Turns the next character typed into its Control character.
        case control
        /// One Control character outright.
        case interrupt
        case paste
    }

    var keys: [Key]
    @Binding var typing: Bool
    var controlling = false
    var enabled = true
    var onKey: (Key) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(keys, id: \.self) { key in
                        Button { onKey(key) } label: { cap(key) }
                            .buttonStyle(.press)
                            .buttonRepeatBehavior(repeats(key) ? .enabled : .disabled)
                            .accessibilityLabel(name(key))
                            .accessibilityAddTraits(key == .control && controlling ? .isSelected : [])
                    }
                }
                .padding(.horizontal, Space.m)
            }
            .disabled(!enabled)
            .opacity(enabled ? 1 : 0.4)
            Button { typing.toggle() } label: {
                Image(systemName: typing ? "keyboard.chevron.compact.down" : "keyboard")
                    .font(.body.weight(.medium))
                    .foregroundStyle(typing ? palette.inkDim : palette.accent)
                    .frame(width: 52, height: 44)
            }
            .buttonStyle(.target)
            .accessibilityLabel(typing ? "Hide Keyboard" : "Show Keyboard")
        }
        .padding(.vertical, 2)
    }

    private func cap(_ key: Key) -> some View {
        let lit = key == .control && controlling
        return Group {
            switch key {
            case .special(_, let label, let symbol):
                if let symbol { Image(systemName: symbol) } else { Text(label) }
            case .text(let text): Text(text).font(.callout.monospaced())
            case .control: Text("ctrl")
            case .interrupt: Text("^C").font(.callout.monospaced())
            case .paste: Image(systemName: "doc.on.clipboard")
            }
        }
        .font(.callout.weight(.medium))
        .foregroundStyle(lit ? palette.accentInk : palette.ink)
        .padding(.horizontal, 6)
        .frame(minWidth: 40, minHeight: 36)
        .background(lit ? palette.accent : palette.raised, in: RoundedRectangle(cornerRadius: Radius.chip, style: .continuous))
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
    }

    private func repeats(_ key: Key) -> Bool {
        if case .special(let special, _, _) = key { return [.up, .down, .left, .right, .backspace].contains(special) }
        return false
    }

    private func name(_ key: Key) -> String {
        switch key {
        case .special(_, let label, _): label
        case .text(let text): text
        case .control: "Control"
        case .interrupt: "Control C"
        case .paste: "Paste"
        }
    }
}

extension KeyBar.Key {
    static let arrows: [KeyBar.Key] = [
        .special(.left, label: "Left", symbol: "arrow.left"), .special(.down, label: "Down", symbol: "arrow.down"),
        .special(.up, label: "Up", symbol: "arrow.up"), .special(.right, label: "Right", symbol: "arrow.right"),
    ]
    static let shell: [KeyBar.Key] = [.special(.escape, label: "esc"), .control, .special(.tab, label: "tab"), .interrupt] + arrows + [.paste, .text("/"), .text("-"), .text("|"), .text("~")]
    static let page: [KeyBar.Key] = [.special(.tab, label: "tab"), .special(.escape, label: "esc")] + arrows + [.paste]
}

extension View {
    /// Keeps quotes and dashes as they are typed in every field: here they are often code or a command, which a curly one breaks.
    func typesPlainly() -> some View {
        onReceive(NotificationCenter.default.publisher(for: UITextView.textDidBeginEditingNotification)) { note in
            guard let field = note.object as? UITextView else { return }
            field.smartDashesType = .no
            field.smartQuotesType = .no
            field.reloadInputViews()
        }
        .onReceive(NotificationCenter.default.publisher(for: UITextField.textDidBeginEditingNotification)) { note in
            guard let field = note.object as? UITextField else { return }
            field.smartDashesType = .no
            field.smartQuotesType = .no
            field.reloadInputViews()
        }
    }
}
