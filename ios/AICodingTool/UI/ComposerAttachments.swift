import PencilKit
import SwiftUI
import UniformTypeIdentifiers

/// A picture waiting to be sent: shrunk on the phone so a camera photo never crosses the line whole.
struct PickedImage: Identifiable {
    /// As many as the desktop's composer strip holds.
    static let limit = 6
    /// The longest side a sent picture keeps: the most a model reads.
    static let longestSide: CGFloat = 1568
    /// The computer's `MAX_PHONE_IMAGE_LENGTH`; a busier picture shrinks until it fits.
    static let maxSourceLength = 8 * 1024 * 1024

    let id = UUID()
    let thumbnail: UIImage
    /// A data URL.
    let source: String

    /// The picture at its sent size, to draw on.
    var picture: UIImage? {
        source.firstIndex(of: ",").flatMap { Data(base64Encoded: String(source[source.index(after: $0)...])) }.flatMap(UIImage.init(data:))
    }

    /// One already made to be sent, from its data URL.
    init?(sent source: String) {
        guard let comma = source.firstIndex(of: ","), let image = Data(base64Encoded: String(source[source.index(after: comma)...])).flatMap(UIImage.init(data:)) else { return nil }
        self.init(shrunk: image, source: source)
    }

    private init(shrunk: UIImage, source: String) {
        thumbnail = shrunk.preparingThumbnail(of: CGSize(width: 168, height: 168 * shrunk.size.height / max(shrunk.size.width, 1))) ?? shrunk
        self.source = source
    }

    /// `jpeg` says the computer takes one, which it is sent when that is smaller than the PNG, as a photo's is many times over.
    static func make(from data: Data, jpeg: Bool) async -> PickedImage? {
        guard let original = UIImage(data: data) else { return nil }
        return await make(from: original, jpeg: jpeg)
    }

    static func make(from original: UIImage, jpeg: Bool) async -> PickedImage? {
        await Task.detached(priority: .userInitiated) {
            var side = min(longestSide, max(original.size.width, original.size.height))
            while side >= 256 {
                let scale = side / max(original.size.width, original.size.height)
                let size = CGSize(width: (original.size.width * scale).rounded(), height: (original.size.height * scale).rounded())
                let format = UIGraphicsImageRendererFormat()
                format.scale = 1
                format.opaque = true
                let shrunk = UIGraphicsImageRenderer(size: size, format: format).image { _ in original.draw(in: CGRect(origin: .zero, size: size)) }
                guard let png = shrunk.pngData() else { return nil }
                let photo = jpeg ? shrunk.jpegData(compressionQuality: 0.8).flatMap { $0.count < png.count ? $0 : nil } : nil
                let source = "data:image/\(photo == nil ? "png" : "jpeg");base64,\((photo ?? png).base64EncodedString())"
                if source.utf8.count <= maxSourceLength {
                    return PickedImage(shrunk: shrunk, source: source)
                }
                side *= 0.75
            }
            return nil
        }.value
    }
}

/// The camera, handing back one photo or nothing.
struct CameraPicker: UIViewControllerRepresentable {
    var onDone: (Data?) -> Void

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(onDone: onDone) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let onDone: (Data?) -> Void

        init(onDone: @escaping (Data?) -> Void) {
            self.onDone = onDone
        }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            onDone((info[.originalImage] as? UIImage)?.jpegData(compressionQuality: 0.9))
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            onDone(nil)
        }
    }
}

/// A file waiting to be sent, read whole when it was picked.
struct PickedFile: Identifiable {
    /// As many as the computer takes from one message.
    static let limit = 6
    /// What the computer's `MAX_PHONE_FILE_LENGTH` holds once encoded.
    static let maxBytes = 9 * 1024 * 1024

    let id = UUID()
    var name: String
    /// Base64.
    var data: String

    enum Unreadable: LocalizedError {
        case tooLarge(String), closed(String)

        var errorDescription: String? {
            switch self {
            case .tooLarge(let name): "\(name) is over 9 MB, the most a message carries."
            case .closed(let name): "\(name) could not be read."
            }
        }
    }

    static func read(_ url: URL) throws -> Data {
        let name = url.lastPathComponent
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        if let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > maxBytes { throw Unreadable.tooLarge(name) }
        guard let data = try? Data(contentsOf: url) else { throw Unreadable.closed(name) }
        if data.count > maxBytes { throw Unreadable.tooLarge(name) }
        return data
    }
}

/// Where what goes with a message comes from.
struct AttachTray: View {
    var canShoot: Bool
    /// Nil on a computer too old to take files.
    var onFiles: (() -> Void)?
    var onLibrary: () -> Void
    var onCamera: () -> Void
    var onPaste: () -> Void
    var onClose: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        TrayFrame(onClose: onClose) {
            VStack(spacing: 0) {
                row("Photo Library", symbol: "photo.on.rectangle", action: onLibrary)
                if canShoot { row("Take Photo", symbol: "camera", action: onCamera).overlay(alignment: .top) { line } }
                if let onFiles { row("Choose Files", symbol: "folder", action: onFiles).overlay(alignment: .top) { line } }
                if UIPasteboard.general.hasImages { row("Paste Picture", symbol: "doc.on.clipboard", action: onPaste).overlay(alignment: .top) { line } }
            }
        }
    }

    private var line: some View { palette.line.frame(height: 0.5).padding(.leading, 48) }

    private func row(_ title: String, symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label {
                Text(title).font(.body).foregroundStyle(palette.ink)
            } icon: {
                Image(systemName: symbol).foregroundStyle(palette.inkDim).frame(width: 22)
            }
            .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
            .padding(.horizontal, 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.target)
    }
}

/// What goes with the message being written, over its words: pictures to draw on, files, and quotes.
struct AttachmentStrip: View {
    @Binding var images: [PickedImage]
    @Binding var files: [PickedFile]
    var quotes: [Annotation]
    var onUnquote: (Annotation) -> Void
    var onMarkUp: (PickedImage) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(quotes, id: \.id) { quote in
                    chip(symbol: "text.quote", title: quote.quote, detail: quote.note.isEmpty ? nil : quote.note, remove: "Remove quote") { onUnquote(quote) }
                }
                ForEach(files) { file in
                    chip(symbol: "doc", title: file.name, detail: nil, remove: "Remove \(file.name)") { files.removeAll { $0.id == file.id } }
                }
                ForEach(images) { image in
                    Button { onMarkUp(image) } label: {
                        Image(uiImage: image.thumbnail)
                            .resizable()
                            .scaledToFill()
                            .frame(width: 72, height: 72)
                            .clipShape(RoundedRectangle(cornerRadius: Radius.block, style: .continuous))
                    }
                    .buttonStyle(.press)
                    .transition(.pop)
                    .overlay(alignment: .topTrailing) {
                        Button { images.removeAll { $0.id == image.id } } label: {
                            Image(systemName: "xmark.circle.fill")
                                .symbolRenderingMode(.palette)
                                .foregroundStyle(palette.ink, palette.raised)
                                .font(.body)
                                .frame(width: 44, height: 44, alignment: .topTrailing)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.target)
                        .offset(x: 8, y: -8)
                        .accessibilityLabel("Remove picture")
                    }
                    .accessibilityLabel("Picture to send")
                    .accessibilityHint("Opens it to draw on")
                }
            }
            .padding(.top, 8)
            .padding(.trailing, 8)
            .animation(.glide, value: images.count + files.count + quotes.count)
        }
    }

    private func chip(symbol: String, title: String, detail: String?, remove: String, onRemove: @escaping () -> Void) -> some View {
        HStack(spacing: 8) {
            Image(systemName: symbol).font(.footnote.weight(.medium)).foregroundStyle(palette.accent)
            VStack(alignment: .leading, spacing: 1) {
                Text(title.replacingOccurrences(of: "\n", with: " ")).font(.footnote.weight(.medium)).foregroundStyle(palette.ink)
                if let detail { Text(detail).font(.caption).foregroundStyle(palette.muted) }
            }
            .lineLimit(1)
            .frame(maxWidth: 190, alignment: .leading)
            .fixedSize(horizontal: true, vertical: false)
            Button(action: onRemove) {
                Image(systemName: "xmark").font(.caption.weight(.bold)).foregroundStyle(palette.muted).frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .buttonStyle(.target)
            .accessibilityLabel(remove)
        }
        .padding(.leading, 12)
        .frame(height: 44)
        .background(palette.raised, in: RoundedRectangle(cornerRadius: Radius.block, style: .continuous))
        .transition(.pop)
    }
}

/// A picture full screen under the system's drawing tools. What is drawn becomes part of it.
struct MarkupScreen: View {
    var picture: UIImage
    var onDone: (UIImage?) -> Void
    @State private var canvas = PKCanvasView()
    @State private var drawn = false

    var body: some View {
        NavigationStack {
            GeometryReader { space in
                let scale = min(space.size.width / picture.size.width, space.size.height / picture.size.height)
                let size = CGSize(width: picture.size.width * scale, height: picture.size.height * scale)
                Image(uiImage: picture)
                    .resizable()
                    .overlay { DrawingCanvas(canvas: canvas) { drawn = !canvas.drawing.strokes.isEmpty } }
                    .frame(width: size.width, height: size.height)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .padding(.bottom, 90)
            .background(Color.black)
            .navigationTitle("Mark Up")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { onDone(nil) } }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { onDone(flattened) }.disabled(!drawn) }
                ToolbarItem(placement: .primaryAction) {
                    Button { canvas.undoManager?.undo() } label: { Image(systemName: "arrow.uturn.backward") }.disabled(!drawn).accessibilityLabel("Undo")
                }
            }
        }
        .preferredColorScheme(.dark)
    }

    private var flattened: UIImage {
        let shown = canvas.bounds
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: picture.size, format: format).image { _ in
            let whole = CGRect(origin: .zero, size: picture.size)
            picture.draw(in: whole)
            canvas.drawing.image(from: shown, scale: picture.size.width / max(shown.width, 1)).draw(in: whole)
        }
    }
}

private struct DrawingCanvas: UIViewRepresentable {
    var canvas: PKCanvasView
    var onChange: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onChange: onChange) }

    func makeUIView(context: Context) -> PKCanvasView {
        canvas.backgroundColor = .clear
        canvas.isOpaque = false
        canvas.drawingPolicy = .anyInput
        /// Colours stay as drawn; the canvas would otherwise adapt them to the dark screen.
        canvas.overrideUserInterfaceStyle = .light
        canvas.delegate = context.coordinator
        context.coordinator.tools.setVisible(true, forFirstResponder: canvas)
        context.coordinator.tools.addObserver(canvas)
        DispatchQueue.main.async { canvas.becomeFirstResponder() }
        return canvas
    }

    func updateUIView(_ view: PKCanvasView, context: Context) {}

    final class Coordinator: NSObject, PKCanvasViewDelegate {
        let tools = PKToolPicker(toolItems: [
            PKToolPickerInkingItem(type: .pen, color: .systemRed, width: 6),
            PKToolPickerInkingItem(type: .marker, color: .systemYellow, width: 24),
            PKToolPickerEraserItem(type: .vector),
        ])
        let onChange: () -> Void

        init(onChange: @escaping () -> Void) { self.onChange = onChange }

        func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) { onChange() }
    }
}
