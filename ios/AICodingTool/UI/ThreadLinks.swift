import SwiftUI

/// Where a thread's words lead when tapped: to another thread, a file or a commit here, or a page in the browser.
private struct ThreadLinks: ViewModifier {
    var model: PhoneModel
    var taskId: String
    @State private var file: FileReference?
    @Environment(\.palette) private var palette

    func body(content: Content) -> some View {
        content
            .environment(\.openURL, OpenURLAction(handler: follow))
            .sheet(item: $file) { file in
                FileViewer(file: file, connection: model.connection).environment(\.palette, palette)
            }
    }

    private func follow(_ url: URL) -> OpenURLAction.Result {
        switch MessageLink(url: url) {
        case .thread(let id):
            guard id != model.view.thread?.id else { return .handled }
            let entry = model.view.groups.lazy.flatMap(\.threads).first { $0.id == id }
            model.openThread(id, title: entry?.title ?? (model.isHome(id) ? MobileHome.title : "Thread"), project: entry?.projectName)
            return .handled
        case .file(let path, let line):
            if model.state.panels { file = FileReference(taskId: taskId, path: path, line: line) }
            return .handled
        case .commit(let hash):
            model.enter(commit: hash)
            return .handled
        case .web, nil:
            return .systemAction
        }
    }
}

extension View {
    func threadLinks(_ model: PhoneModel, taskId: String) -> some View { modifier(ThreadLinks(model: model, taskId: taskId)) }
}
