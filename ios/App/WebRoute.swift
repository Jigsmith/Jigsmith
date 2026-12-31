import Foundation

/// Where an address leads when a page in the app asks for it. The gallery and
/// artifact pages stay in the web view. A few addresses name native screens,
/// and everything else belongs in the browser.
enum WebRoute: Equatable {
    case page
    /// The server wants a sign-in, so the web view’s session has ended.
    case signIn(returnTo: String?)
    case homeScreen(String)
    case templates
    case settings
    case outside
    case refused

    /// Mirrors the server’s appPages. The server decides what a page may read.
    private static let pages: Set = ["/", "/activity", "/search", "/shared", "/shared-by-me", "/new"]

    init(_ url: URL, app: Origin) {
        guard Origin.of(url) == app else {
            // Pages hand mail, phone and web links to the system. No page may
            // open another app through a scheme of its own.
            self = ["https", "http", "mailto", "tel", "sms"].contains(url.scheme?.lowercased()) ? .outside : .refused
            return
        }
        let path = url.path(percentEncoded: true)
        let parts = path.split(separator: "/", omittingEmptySubsequences: false).dropFirst().map(String.init)
        if Self.pages.contains(path) || path.hasPrefix("/artifacts/") || path.hasPrefix("/api/artifacts/")
            || path.hasPrefix("/mobile/open/") {
            self = .page
        } else if path == "/auth/login" {
            let next = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "next" }
            self = .signIn(returnTo: next?.value)
        } else if parts.count == 3, parts[0] == "mobile", parts[1] == "home-screen", Origin.isIdentifier(parts[2]) {
            self = .homeScreen(parts[2])
        } else if path == "/mobile/templates" {
            self = .templates
        } else if ["/settings", "/profile"].contains(path), url.fragment() == nil {
            self = .settings
        } else {
            self = .outside
        }
    }

    /// The artifact whose page or editor this is.
    static func artifact(_ url: URL?) -> String? {
        guard let parts = url?.pathComponents, parts.count >= 3, parts[1] == "artifacts",
              Origin.isIdentifier(parts[2]) else { return nil }
        return parts[2]
    }
}
