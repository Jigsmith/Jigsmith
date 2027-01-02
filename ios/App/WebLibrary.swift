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
    /// The page asked for last. A failure and a retry are about this one, which
    /// may never have opened.
    @ObservationIgnored private var wanted: URL
    @ObservationIgnored private var signingIn: Task<Void, Error>?
    @ObservationIgnored private var signedInAt = Date.distantPast
    /// Signs in again well before the session ends, while the app stays open.
    @ObservationIgnored private var renewal: Task<Void, Never>?
    @ObservationIgnored private var question: Task<Bool, Never>?
    @ObservationIgnored private var renderOrigin: Origin?
    @ObservationIgnored private var visiting: String?
    @ObservationIgnored private var downloads = [ObjectIdentifier: URL]()

    init?(_ client: DeviceClient, library: LibrarySession) {
        guard let origin = try? client.enrollment.api.origin else { return nil }
        self.client = client
        self.library = library
        self.origin = origin
        wanted = origin.url.appending(path: "/")
        let configuration = WKWebViewConfiguration()
        // Pages keep unsent drafts and pictures here until sign-out.
        configuration.websiteDataStore = WKWebsiteDataStore(forIdentifier: client.enrollment.generation)
        configuration.allowsInlineMediaPlayback = true
        view = PageView(frame: .zero, configuration: configuration)
        super.init()
        let page = PageRequests(self)
        for request in PageRequests.Name.allCases {
            configuration.userContentController.addScriptMessageHandler(page, contentWorld: .page, name: request.rawValue)
        }
        PageView.watchFields(configuration.userContentController)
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
        renewal?.cancel()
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
        await show(url)
    }

    func retry() async { await show(wanted) }

    private func show(_ url: URL) async {
        wanted = url
        if phase != .ready { phase = .opening }
        do {
            try await signIn()
            // Another page may have been asked for while this one waited.
            if wanted == url { view.load(URLRequest(url: url)) }
        } catch where wanted == url { fail(error) } catch { /* The later page reports its own. */ }
    }

    /// Keeps a page that stayed open for hours signed in.
    func resume() async {
        guard phase == .ready, signedInAt.timeIntervalSinceNow < -3600 else { return }
        _ = await renew()
    }

    /// Saved data or a definition may have changed since the page opened.
    func refreshWidgets() async {
        if let visiting { await library?.didEdit(visiting, using: client) }
    }

    private struct PageSession: Decodable {
        let cookie: String
        let value: String
        let expires: Int64
        let renderOrigin: String
    }

    /// Everything that needs a session at once shares one.
    private func signIn() async throws {
        let task = signingIn ?? Task { try await requestSession() }
        signingIn = task
        defer { if signingIn == task { signingIn = nil } }
        try await task.value
    }

    private func requestSession() async throws {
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
        let life = Date(timeIntervalSince1970: TimeInterval(session.expires)).timeIntervalSinceNow
        renewal?.cancel()
        renewal = Task { [weak self] in
            try? await Task.sleep(for: .seconds(max(60, life / 2)))
            if !Task.isCancelled { _ = await self?.renew() }
        }
    }

    /// Gives the page on screen a new session and says whether it has one. Several
    /// requests refused together share the one the first of them asked for.
    fileprivate func renew() async -> Bool {
        if signingIn == nil && signedInAt.timeIntervalSinceNow > -5 { return true }
        do {
            try await signIn()
            return true
        } catch {
            library?.handleExpiration(error, from: client)
            return false
        }
    }

    private func fail(_ error: Error) {
        library?.handleExpiration(error, from: client)
        // Nothing was sent that could be in doubt, so say what to do about it.
        let reason = (error as? MobileError == .uncertain ? MobileError.offline : error).localizedDescription
        guard phase == .ready else { phase = .failed(reason); return }
        // The page before it is still there, with whatever was being done on it.
        Task {
            if await ask(title: String(localized: "Couldn’t open the page"), message: reason, confirm: String(localized: "Try again")) {
                await retry()
            }
        }
    }

    // MARK: Asking before AI is used

    private var allowsAIKey: String { "aiAllowed/" + client.enrollment.generation.uuidString }

    /// Asks once for this sign-in. Pages wait for the answer before sending
    /// anything a model would read.
    fileprivate func allowsAI() async -> Bool {
        let task = question ?? Task { await askToUseAI() }
        question = task
        defer { if question == task { question = nil } }
        return await task.value
    }

    private func askToUseAI() async -> Bool {
        if UserDefaults.standard.bool(forKey: allowsAIKey) { return true }
        let service = client.enrollment.customServer(defaultWebsite: library?.defaultWebsite)?.replacing("https://", with: "") ?? "Jigsmith"
        let allowed = await ask(
            title: String(localized: "Use AI in Jigsmith?"),
            message: String(localized: "When you use the agent, or an artifact that uses AI, \(service) may share your messages, chat history, artifact contents and saved data with its AI provider. Data you keep private from the agent isn’t shared with it. The agent can edit your artifacts. Charges may apply."),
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

/// What a page may ask of the app (api.js). Artifacts run in frames of the same
/// page and can reach every handler, so only the page itself gets an answer.
/// Held apart from the view it belongs to, which would otherwise keep itself alive.
private final class PageRequests: NSObject, WKScriptMessageHandlerWithReply {
    enum Name: String, CaseIterable { case jigsmithAI, jigsmithSession }

    private weak var library: WebLibrary?
    init(_ library: WebLibrary) { self.library = library }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard let library, library.isPage(message.frameInfo), let name = Name(rawValue: message.name) else { return (false, nil) }
        return switch name {
        case .jigsmithAI: (await library.allowsAI(), nil)
        case .jigsmithSession: (await library.renew(), nil)
        }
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
        case .page:
            wanted = url
            return .allow
        case .homeScreen(let id): library?.showHomeScreen(id)
        case .templates: library?.sheet = .templates
        case .settings: library?.sheet = .settings
        case .signIn(let path): Task { await signInAgain(returnTo: path ?? "/") }
        case .outside: UIApplication.shared.open(url)
        case .refused: break
        }
        return .cancel
    }

    private func signInAgain(returnTo path: String) async {
        // A new session that is refused at once will be refused again.
        guard signedInAt.timeIntervalSinceNow < -5 else { return fail(MobileError.unavailable) }
        await open(path)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        // A server that is down answers with a page that leads nowhere.
        if response.isForMainFrame, let status = (response.response as? HTTPURLResponse)?.statusCode, status >= 500 {
            fail(MobileError.unavailable)
            return .cancel
        }
        return response.isDownload ? .download : .allow
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        phase = .ready
        view.isOpaque = true
        let current = WebRoute.artifact(webView.url)
        if let visiting, visiting != current { Task { await library?.didEdit(visiting, using: client) } }
        visiting = current
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        didFail(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { didFail(error) }

    private func didFail(_ error: Error) {
        let error = error as NSError
        // A navigation the app took over, turned into a download or replaced.
        if error.code == NSURLErrorCancelled || error.domain == "WebKitErrorDomain" { return }
        fail(MobileError.offline)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }
}

extension WebLibrary: WKUIDelegate {
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        let name = view.title?.components(separatedBy: " — Jigsmith").first ?? ""
        let popup = WebPopup(configuration, name: name, app: origin, render: renderOrigin)
        popup.didOpen = { [weak self, weak popup] in self?.popup = popup }
        popup.didClose = { [weak self, weak popup] in if self?.popup === popup { self?.popup = nil } }
        popup.save = { [weak self] in self?.keep($0) }
        popup.openPage = { [weak self, weak popup] url in
            popup?.didClose()
            Task { await self?.show(url) }
        }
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
