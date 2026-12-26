import SwiftUI
import UIKit

/// A reply as text to select from. The selection, or the whole reply without one, goes with the next message, with a note on it.
struct QuoteSheet: View {
    var onQuote: (Annotation) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var selected = ""
    @State private var note = ""
    private let text: String

    init(text: String, onQuote: @escaping (Annotation) -> Void) {
        self.text = PlainText.reading(text)
        self.onQuote = onQuote
    }

    var body: some View {
        NavigationStack {
            SelectableText(text: text, color: UIColor(palette.ink), tint: UIColor(palette.accent)) { selected = $0 }
                .padding(.horizontal, Space.page)
                .safeAreaInset(edge: .bottom) {
                    TextField(selected.isEmpty ? "Note on this reply" : "Note on the selection", text: $note, axis: .vertical)
                        .lineLimit(1...4)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 13)
                        .background(palette.raised, in: RoundedRectangle(cornerRadius: Radius.row, style: .continuous))
                        .padding(.horizontal, Space.page)
                        .padding(.vertical, Space.s)
                        .background(palette.menu)
                }
                .background(palette.menu)
                .navigationTitle(selected.isEmpty ? "Quote Reply" : "Quote Selection")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    SheetConfirm(label: "Quote", enabled: true, onCancel: { dismiss() }) {
                        onQuote(Annotation(id: UUID().uuidString.lowercased(), quote: selected.isEmpty ? text : selected, note: note.trimmingCharacters(in: .whitespacesAndNewlines), anchor: nil))
                        dismiss()
                    }
                }
        }
        .tint(palette.accent)
        .presentationDragIndicator(.visible)
    }
}

/// Text the system's own handles select within, telling what is selected as it changes.
private struct SelectableText: UIViewRepresentable {
    var text: String
    var color: UIColor
    var tint: UIColor
    var onSelect: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onSelect: onSelect) }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.backgroundColor = .clear
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textContainerInset = UIEdgeInsets(top: 12, left: 0, bottom: 12, right: 0)
        view.textContainer.lineFragmentPadding = 0
        view.alwaysBounceVertical = true
        view.delegate = context.coordinator
        view.text = text
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        view.textColor = color
        view.tintColor = tint
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        let onSelect: (String) -> Void

        init(onSelect: @escaping (String) -> Void) { self.onSelect = onSelect }

        func textViewDidChangeSelection(_ view: UITextView) {
            onSelect(view.selectedTextRange.flatMap(view.text(in:)) ?? "")
        }
    }
}
