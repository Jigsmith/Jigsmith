import SwiftUI
import WebKit

/// The web gallery, shown as it is. The server gives this device a page session
/// that reaches the gallery and artifacts only, and ends when the device is
/// signed out or revoked. Everything a page cannot do itself comes through here:
/// native screens, new windows, downloads, dialogs and the AI question.
@Observable @MainActor
final class WebLibrary: NSObject {
    enum Phase: Equatable { case opening, ready, failed(String) }

    private(set) var phase = Phase.opening
    /// An artifact on its own, outside its page.
    var popup: WebPopup?
    @ObservationIgnored let view: WKWebView
    @ObservationIgnored private let client: DeviceClient
    @ObservationIgnored private weak var library: LibrarySession?
    @ObservationIgnored private let origin: Origin
    @ObservationIgnored private var signedInAt = Date.distantPast
    @ObservationIgnored private var renderOrigin: Origin?
    @ObservationIgnored private var visiting: String?
    @ObservationIgnored private var downloads = [ObjectIdentifier: URL]()

    init?(_ client: DeviceClient, library: LibrarySession) {
        guard let origin = try? client.enrollment.api.origin else { return nil }
        self.client = client
        self.library = library
        self.origin = origin
        let configuration = WKWebViewConfiguration()
        // Pages keep unsent drafts and pictures here until sign-out.
        configuration.websiteDataStore = WKWebsiteDataStore(forIdentifier: client.enrollment.generation)
        configuration.allowsInlineMediaPlayback = true
        view = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        configuration.userContentController.addScriptMessageHandler(AIQuestion(self), contentWorld: .page, name: "jigsmithAI")
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsBackForwardNavigationGestures = true
        // Clear until a page can color the edges around itself.
        view.isOpaque = false
        #if DEBUG
        view.isInspectable = true
        #endif
    }

    /// Deletes what earlier accounts’ pages kept on this device.
    static func forget(except current: Enrollment?) async {
        // Listing stores before WebKit has started crashes it.
        _ = WKWebsiteDataStore.default()
        for id in await WKWebsiteDataStore.allDataStoreIdentifiers where id != current?.generation {
            try? await WKWebsiteDataStore.remove(forIdentifier: id)
        }
    }

    /// Stops the pages at sign-out. Their data goes once the view is gone.
    @discardableResult
    func close() -> Task<Void, Never> {
        view.stopLoading()
        view.navigationDelegate = nil
        view.uiDelegate = nil
        view.configuration.userContentController.removeAllScriptMessageHandlers()
        let store = view.configuration.websiteDataStore
        return Task { await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) }
    }

    // MARK: Pages

    func start() async {
        if phase != .ready { await open("/") }
    }

    /// Shows a page of this server, given as a path with an optional query.
    func open(_ path: String) async {
        guard let url = URL(string: path, relativeTo: origin.url)?.absoluteURL, WebRoute(url, app: origin) == .page
        else { return }
        if phase != .ready { phase = .opening }
        do {
            try await signIn()
            view.load(URLRequest(url: url))
        } catch { fail(error) }
    }

    func retry() async {
        phase = .opening
        await open(view.url.flatMap(relative) ?? "/")
    }

    /// Keeps a page that stayed open for hours signed in.
    func resume() async {
        guard phase == .ready, signedInAt.timeIntervalSinceNow < -3600 else { return }
        do { try await signIn() } catch MobileError.expired { fail(MobileError.expired) } catch { /* Try on the next visit. */ }
    }

    /// Saved data or a definition may have changed since the page opened.
    func leaveArtifact() async {
        guard let visiting else { return }
        self.visiting = nil
        await library?.didEdit(visiting, using: client)
    }

    private struct PageSession: Decodable {
        let cookie: String
        let value: String
        let expires: Int64
        let renderOrigin: String
    }

    private func signIn() async throws {
        let session: PageSession
        do { session = try await client.request("/web-session", method: "POST", limit: 4096) }
        catch MobileError.missing {
            throw MobileError.invalid(String(localized: "This server is too old to show your gallery in the app. Ask its owner to update Jigsmith."))
        }
        guard let host = origin.url.host(), let cookie = HTTPCookie(properties: [
            .name: session.cookie, .value: session.value, .domain: host, .path: "/", .secure: true,
            .sameSitePolicy: HTTPCookieStringPolicy.sameSiteLax, HTTPCookiePropertyKey("HttpOnly"): true
        ]) else { throw MobileError.incompatible }
        renderOrigin = Origin(session.renderOrigin)
        await view.configuration.websiteDataStore.httpCookieStore.setCookie(cookie)
        signedInAt = .now
    }

    private func relative(_ url: URL) -> String? {
        guard Origin.of(url) == origin else { return nil }
        let query = url.query(percentEncoded: true).map { "?" + $0 } ?? ""
        return url.path(percentEncoded: true) + query
    }

    private func fail(_ error: Error) {
        library?.handleExpiration(error, from: client)
        // Nothing was sent that could be in doubt, so say what to do about it.
        let reason = error as? MobileError == .uncertain ? MobileError.offline : error
        phase = .failed(reason.localizedDescription)
    }

    // MARK: Asking before AI is used

    private var allowsAIKey: String { "aiAllowed/" + client.enrollment.generation.uuidString }

    /// Asks once for this sign-in. Pages wait for the answer before sending
    /// anything a model would read.
    fileprivate func allowsAI() async -> Bool {
        if UserDefaults.standard.bool(forKey: allowsAIKey) { return true }
        let service = client.enrollment.customServer(defaultWebsite: library?.defaultWebsite) ?? "Jigsmith"
        let allowed = await ask(
            title: String(localized: "Use AI in Jigsmith?"),
            message: String(localized: "When you use the agent, \(service) may share your messages, chat history, artifact contents and saved data with its AI provider. Data you keep private from the agent isn’t shared. The agent can edit your artifacts. Charges may apply."),
            confirm: String(localized: "Allow"))
        if allowed { UserDefaults.standard.set(true, forKey: allowsAIKey) }
        return allowed
    }

    fileprivate func isPage(_ frame: WKFrameInfo) -> Bool {
        frame.isMainFrame && frame.webView === view && frame.request.url.flatMap(Origin.of) == origin
    }

    private func ask(title: String?, message: String, confirm: String, cancel: Bool = true) async -> Bool {
        guard let presenter = view.window?.rootViewController?.topmost else { return false }
        return await withCheckedContinuation { answer in
            let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
            if cancel {
                alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { _ in answer.resume(returning: false) })
            }
            alert.addAction(UIAlertAction(title: confirm, style: .default) { _ in answer.resume(returning: true) })
            presenter.present(alert, animated: true)
        }
    }
}

/// Artifacts run in frames of the same page and can reach every handler, so
/// only the page itself gets an answer. Held apart from the view it belongs to,
/// which would otherwise keep itself alive.
private final class AIQuestion: NSObject, WKScriptMessageHandlerWithReply {
    private weak var library: WebLibrary?
    init(_ library: WebLibrary) { self.library = library }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard let library, library.isPage(message.frameInfo) else { return (false, nil) }
        return (await library.allowsAI(), nil)
    }
}

extension WebLibrary: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 preferences: WKWebpagePreferences) async -> (WKNavigationActionPolicy, WKWebpagePreferences) {
        (decide(action), preferences)
    }

    private func decide(_ action: WKNavigationAction) -> WKNavigationActionPolicy {
        // An artifact’s frame is governed by the policy the server sends with
        // it. A new window is decided when it opens.
        guard let frame = action.targetFrame, frame.isMainFrame, let url = action.request.url else { return .allow }
        if action.shouldPerformDownload { return .download }
        switch WebRoute(url, app: origin) {
        case .page: return .allow
        case .homeScreen(let id): library?.showHomeScreen(id)
        case .templates: library?.sheet = .templates
        case .settings: library?.sheet = .settings
        case .signIn(let path): Task { await renew(path) }
        case .outside: UIApplication.shared.open(url)
        case .refused: break
        }
        return .cancel
    }

    private func renew(_ path: String?) async {
        // A new session that is refused at once will be refused again.
        guard signedInAt.timeIntervalSinceNow < -5 else { return fail(MobileError.unavailable) }
        await open(path ?? "/")
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        response.isDownload ? .download : .allow
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        phase = .ready
        view.isOpaque = true
        let current = WebRoute.artifact(webView.url)
        if let visiting, visiting != current { Task { await library?.didEdit(visiting, using: client) } }
        visiting = current
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let error = error as NSError
        // A navigation the app took over, turned into a download or replaced.
        if error.code == NSURLErrorCancelled || error.domain == "WebKitErrorDomain" { return }
        phase = .failed(MobileError.offline.localizedDescription)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }
}

extension WebLibrary: WKUIDelegate {
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        let popup = WebPopup(configuration, app: origin, render: renderOrigin)
        popup.didOpen = { [weak self, weak popup] in self?.popup = popup }
        popup.didClose = { [weak self] in self?.popup = nil }
        popup.save = { [weak self] in self?.keep($0) }
        return popup.view
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        _ = await ask(title: nil, message: message, confirm: String(localized: "OK"), cancel: false)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await ask(title: nil, message: message, confirm: String(localized: "Continue"))
    }
}

extension WebLibrary: WKDownloadDelegate {
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { keep(download) }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { keep(download) }

    func keep(_ download: WKDownload) { download.delegate = self }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let folder = URL.temporaryDirectory.appending(path: "Downloads/" + UUID().uuidString, directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appending(component: suggestedFilename)
        downloads[ObjectIdentifier(download)] = file
        return file
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = downloads.removeValue(forKey: ObjectIdentifier(download)),
              let presenter = view.window?.rootViewController?.topmost else { return }
        let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        sheet.completionWithItemsHandler = { _, _, _, _ in
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
        }
        // iPad shows it beside the bar the download came from.
        sheet.popoverPresentationController?.sourceView = view
        sheet.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.maxY - 60, width: 1, height: 1)
        presenter.present(sheet, animated: true)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads[ObjectIdentifier(download)] = nil
        Task { _ = await ask(title: nil, message: String(localized: "Couldn’t download the file. Try again."), confirm: String(localized: "OK"), cancel: false) }
    }
}

extension WKNavigationResponse {
    /// A file to keep, such as an exported artifact, instead of a page.
    var isDownload: Bool {
        let disposition = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
        return !canShowMIMEType || disposition?.lowercased().hasPrefix("attachment") == true
    }
}

extension UIViewController {
    var topmost: UIViewController { presentedViewController.map { $0.isBeingDismissed ? self : $0.topmost } ?? self }
}
