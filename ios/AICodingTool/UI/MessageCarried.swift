import SwiftUI

/// What a message carried beside its words, over its bubble: pictures, files that open, quotes, pasted blocks and skills.
struct MessageCarried: View {
    var message: MobileMessage
    @Environment(\.palette) private var palette
    @Environment(\.openURL) private var openURL
    @State private var opened: Set<Int> = []

    var body: some View {
        if let images = message.images, images > 0 {
            if let id = message.id {
                SentPicturesView(messageId: id, count: images)
            } else {
                pill("\(images) \(images == 1 ? "picture" : "pictures")", symbol: "photo")
            }
        }
        ForEach(Array((message.quotes ?? []).enumerated()), id: \.offset) { _, quote in
            VStack(alignment: .leading, spacing: 6) {
                Text(quote.quote.trimmingCharacters(in: .whitespacesAndNewlines))
                    .foregroundStyle(palette.muted)
                    .lineLimit(4)
                    .padding(.leading, 10)
                    .overlay(alignment: .leading) { Capsule().fill(palette.lineStrong).frame(width: 2.5) }
                if !quote.note.isEmpty { Text(quote.note).foregroundStyle(palette.ink) }
            }
            .font(.footnote)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(palette.sunken, in: RoundedRectangle(cornerRadius: Radius.block, style: .continuous))
            .accessibilityElement(children: .combine)
        }
        ForEach(Array((message.pastes ?? []).enumerated()), id: \.offset) { index, paste in
            Button {
                withAnimation(.glide) { if opened.remove(index) == nil { opened.insert(index) } }
            } label: {
                if opened.contains(index) {
                    Text(paste)
                        .font(.caption.monospaced())
                        .foregroundStyle(palette.inkDim)
                        .multilineTextAlignment(.leading)
                        .padding(12)
                        .background(palette.sunken, in: RoundedRectangle(cornerRadius: Radius.block, style: .continuous))
                } else {
                    pill("Pasted text", symbol: "text.alignleft")
                }
            }
            .buttonStyle(.target)
            .accessibilityHint(opened.contains(index) ? "Folds it" : "Shows it")
        }
        ForEach(Array((message.files ?? []).enumerated()), id: \.offset) { _, file in
            if file.folder == true {
                pill(file.name, symbol: "folder")
            } else {
                Button { if let url = MessageLink.file(path: file.path, line: nil).url { openURL(url) } } label: { pill(file.name, symbol: "doc") }
                    .buttonStyle(.target)
                    .accessibilityHint("Opens the file")
            }
        }
        ForEach(message.skills ?? [], id: \.self) { pill("/\($0)", symbol: "sparkles") }
    }

    private func pill(_ title: String, symbol: String) -> some View {
        Label(title, systemImage: symbol)
            .font(.caption.weight(.medium))
            .foregroundStyle(palette.inkDim)
            .lineLimit(1)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(palette.raised, in: Capsule())
    }
}

/// What a user wrote, with the threads they named as links.
struct TypedText: View {
    var text: String
    @Environment(\.palette) private var palette

    var body: some View {
        Text(written)
    }

    private var written: AttributedString {
        MessageLink.pieces(text).reduce(into: AttributedString()) { result, piece in
            var words = AttributedString(piece.text)
            if let url = piece.link?.url {
                words.link = url
                words.foregroundColor = palette.accent
                words.underlineStyle = .single
            }
            result += words
        }
    }
}
