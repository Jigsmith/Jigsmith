import SwiftUI
import WebKit

/// A window a page opened. An artifact on its own is shown over the gallery, and
/// a gallery page opens in the gallery’s own view, which has what such pages need
/// from the app. Any other site, such as a service to connect, opens in the browser.
@Observable @MainActor
final class WebPopup: NSObject, Identifiable, WKNavigationDelegate, WKUIDelegate {
    private(set) var title: String
    @ObservationIgnored let view: WKWebView
    @ObservationIgnored var didOpen: () -> Void = {}
    @ObservationIgnored var didClose: () -> Void = {}
    @ObservationIgnored var openPage: (URL) -> Void = { _ in }
    @ObservationIgnored var save: (WKDownload) -> Void = { _ in }
    @ObservationIgnored private let app: Origin
    @ObservationIgnored private let render: Origin?
    // Nothing else holds the window until it has a page to show.
    @ObservationIgnored private var opening: WebPopup?

    /// Opened as the artifact `name`, whose own document may not have a title.
    init(_ configuration: WKWebViewConfiguration, name: String, app: Origin, render: Origin?) {
        title = name
        view = PageView(frame: .zero, configuration: configuration)
        self.app = app
        self.render = render
        super.init()
        opening = self
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsBackForwardNavigationGestures = true
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard action.targetFrame?.isMainFrame == true, let url = action.request.url, url.absoluteString != "about:blank"
        else { return .allow }
        if action.shouldPerformDownload { return .download }
        let route = WebRoute(url, app: app)
        if route == .page && !Self.showsArtifact(url) { openPage(url) }
        else if route == .page || Origin.of(url).map({ $0 == render }) == true {
            if opening != nil {
                didOpen()
                opening = nil
            }
            return .allow
        }
        if route == .outside { await UIApplication.shared.open(url) }
        if opening != nil {
            opening = nil
            didClose()
        }
        return .cancel
    }

    /// Addresses that lead straight to an artifact’s own document or file.
    private static func showsArtifact(_ url: URL) -> Bool {
        url.lastPathComponent == "open" || url.path().hasPrefix("/api/") || url.path().hasPrefix("/mobile/open/")
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let own = webView.title, !own.isEmpty { title = own }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        response.isDownload ? .download : .allow
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { save(download) }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { save(download) }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, WebRoute(url, app: app) == .outside { UIApplication.shared.open(url) }
        return nil
    }

    func webViewDidClose(_ webView: WKWebView) {
        opening = nil
        didClose()
    }
}

struct WebPopupView: View {
    let popup: WebPopup

    var body: some View {
        NavigationStack {
            WebPage(view: popup.view)
                .ignoresSafeArea(edges: .bottom)
                .navigationTitle(Text(verbatim: popup.title))
                .navigationBarTitleDisplayMode(.inline)
                .toolbarBackground(Color.paper, for: .navigationBar)
                .toolbarBackground(.visible, for: .navigationBar)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) { Button("Done", action: popup.didClose) }
                }
        }
    }
}

/// A web view someone else owns, sized to the reader’s text setting.
struct WebPage: View {
    @Environment(\.dynamicTypeSize) private var type
    let view: WKWebView

    var body: some View {
        GeometryReader { area in
            WebFrame(view: view, scale: PageScale(type, width: area.size.width))
        }
    }
}

/// Pages set their own type sizes, so larger text enlarges the whole page and
/// lays it out again in the narrower space that leaves. Past the narrowest
/// layout only the words grow.
struct PageScale: Equatable {
    /// Pages are laid out for phones down to this width.
    static let narrowest = 320.0

    /// Past this, words outgrow the controls that hold them.
    static let widest = 1.35

    let factor: Double
    let words: Double
    private let width: Double

    init(_ type: DynamicTypeSize, width: Double) {
        let wanted: Double = switch type {
        case .xSmall, .small, .medium, .large: 1
        case .xLarge: 1.1
        case .xxLarge: 1.2
        case .xxxLarge: 1.3
        case .accessibility1: 1.5
        case .accessibility2: 1.75
        default: 2
        }
        factor = max(1, min(wanted, width / Self.narrowest))
        words = min(wanted / factor, Self.widest)
        self.width = width
    }

    /// Rewrites the width a page asked to be laid out at.
    var script: String {
        let layout = factor == 1 ? "device-width" : String(Int((width / factor).rounded(.up)))
        return """
        { const viewport = document.querySelector('meta[name="viewport"]');
          if (viewport) viewport.content = viewport.content
            .replace(/\\bwidth=[^,]*/, 'width=\(layout)')
            .replace(/initial-scale=[^,]*/, 'initial-scale=\(factor)');
          document.documentElement.style.fontSize = '\(Int(words * 100))%'; }
        """
    }
}

/// A web view that shows the bar of arrows and Done above the keyboard only
/// where it helps: on a form’s fields, whose number pad has no other way to
/// close. Somebody writing a message keeps that room for the page.
final class PageView: WKWebView {
    private var composing = false {
        didSet { if composing != oldValue { firstResponder(in: scrollView)?.reloadInputViews() } }
    }
    override var inputAccessoryView: UIView? { composing ? nil : super.inputAccessoryView }

    private func firstResponder(in view: UIView) -> UIView? {
        view.isFirstResponder ? view : view.subviews.lazy.compactMap(firstResponder).first
    }

    /// Pages and the windows they open share one controller, so once is enough.
    static func watchFields(_ pages: WKUserContentController) {
        pages.add(FieldWatch(), contentWorld: .defaultClient, name: "field")
    }

    private final class FieldWatch: NSObject, WKScriptMessageHandler {
        func userContentController(_ pages: WKUserContentController, didReceive message: WKScriptMessage) {
            (message.webView as? PageView)?.composing = message.body as? Bool == true
        }
    }

    /// WebKit reveals a field before the page gets shorter, and not again after.
    /// Runs in every frame, because the field may be an artifact’s own.
    static let followsField = WKUserScript(source: """
        addEventListener("focusin", ({ target }) => {
          webkit.messageHandlers.field.postMessage(target.matches("textarea, [contenteditable]"));
        });
        addEventListener("resize", () => {
          const field = document.activeElement;
          if (!field?.matches("input, textarea, select, [contenteditable]")) return;
          const { top, bottom } = field.getBoundingClientRect();
          // An editor taller than the page keeps its own cursor in view.
          const fits = bottom - top < innerHeight;
          if (fits && (top < 0 || bottom > innerHeight)) field.scrollIntoView({ block: "center" });
        });
        """, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: .defaultClient)
}

private struct WebFrame: UIViewRepresentable {
    let view: WKWebView
    let scale: PageScale

    @MainActor
    final class Coordinator {
        let typing: TypingZoom
        var scale: PageScale?
        init(_ view: WKWebView) { typing = TypingZoom(view) }
    }

    func makeCoordinator() -> Coordinator { Coordinator(view) }
    /// The page gets shorter for the keyboard. Were it covered instead, WebKit
    /// would push the page’s own controls off the top to show the field.
    func makeUIView(context: Context) -> UIView {
        let area = UIView()
        area.addSubview(view)
        area.keyboardLayoutGuide.usesBottomSafeArea = false
        view.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            view.topAnchor.constraint(equalTo: area.topAnchor),
            view.leadingAnchor.constraint(equalTo: area.leadingAnchor),
            view.trailingAnchor.constraint(equalTo: area.trailingAnchor),
            view.bottomAnchor.constraint(equalTo: area.keyboardLayoutGuide.topAnchor)
        ])
        return area
    }

    func updateUIView(_ area: UIView, context: Context) {
        guard context.coordinator.scale != scale else { return }
        context.coordinator.scale = scale
        // Now, and for every page that follows.
        let pages = view.configuration.userContentController
        pages.removeAllUserScripts()
        pages.addUserScript(WKUserScript(source: scale.script, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        pages.addUserScript(PageView.followsField)
        view.evaluateJavaScript(scale.script)
    }
}

/// WebKit magnifies the page around a small text field and leaves it that way.
/// This puts the page back once the keyboard is gone.
@MainActor
final class TypingZoom: NSObject {
    private weak var view: WKWebView?
    private var scale: CGFloat?

    init(_ view: WKWebView) {
        self.view = view
        super.init()
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(remember), name: UIResponder.keyboardWillShowNotification, object: nil)
        center.addObserver(self, selector: #selector(restore), name: UIResponder.keyboardDidHideNotification, object: nil)
    }

    // The keyboard announces itself again for each field it moves to.
    @objc private func remember() { scale = scale ?? view?.scrollView.zoomScale }

    @objc private func restore() {
        if let scale { view?.scrollView.setZoomScale(scale, animated: !UIAccessibility.isReduceMotionEnabled) }
        scale = nil
    }
}
