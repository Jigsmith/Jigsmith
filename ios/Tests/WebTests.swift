import WebKit
import XCTest
@testable import Jigsmith

final class WebTests: XCTestCase {
    private let app = Origin("https://example.org")!

    private func route(_ address: String) throws -> WebRoute {
        WebRoute(try XCTUnwrap(URL(string: address)), app: app)
    }

    func testGalleryPagesStayInTheApp() throws {
        for path in ["", "/", "/search?q=run", "/shared", "/new", "/artifacts/a-1", "/artifacts/a-1/edit#home-screen",
                     "/api/artifacts/a-1/export", "/mobile/open/a-1"] {
            XCTAssertEqual(try route("https://example.org" + (path.isEmpty ? "/" : path)), .page, path)
        }
        XCTAssertEqual(WebRoute.artifact(URL(string: "https://example.org/artifacts/a-1/edit")), "a-1")
        XCTAssertNil(WebRoute.artifact(URL(string: "https://example.org/search")))
        XCTAssertNil(WebRoute.artifact(nil))
    }

    func testNativeScreensTakeTheirAddresses() throws {
        XCTAssertEqual(try route("https://example.org/mobile/home-screen/a-1"), .homeScreen("a-1"))
        XCTAssertEqual(try route("https://example.org/mobile/home-screen/a%2F1"), .outside)
        XCTAssertEqual(try route("https://example.org/mobile/templates"), .templates)
        XCTAssertEqual(try route("https://example.org/settings"), .settings)
        // A page that asks for one part of Settings means the full web page.
        XCTAssertEqual(try route("https://example.org/settings#agent"), .outside)
        XCTAssertEqual(try route("https://example.org/auth/login?next=/artifacts/a-1"), .signIn(returnTo: "/artifacts/a-1"))
    }

    func testOtherSitesLeaveAndSchemesStop() throws {
        for address in ["https://elsewhere.org/", "http://example.org/", "https://example.org:8443/",
                        "https://example.org/connections", "mailto:a@example.org", "tel:123"] {
            XCTAssertEqual(try route(address), .outside, address)
        }
        for address in ["com.momja.jigsmith://tool/a", "shortcuts://run", "file:///etc/hosts", "javascript:alert(1)"] {
            XCTAssertEqual(try route(address), .refused, address)
        }
    }

    func testLargeTextNeverLaysAPageOutBelowItsNarrowestWidth() {
        XCTAssertEqual(PageScale(.large, width: 402).factor, 1)
        XCTAssertTrue(PageScale(.large, width: 402).script.contains("width=device-width"))
        XCTAssertEqual(PageScale(.xxLarge, width: 402).factor, 1.2)
        XCTAssertTrue(PageScale(.xxLarge, width: 402).script.contains("width=335"))
        XCTAssertEqual(PageScale(.xxLarge, width: 402).words, 1)
        XCTAssertEqual(PageScale(.accessibility5, width: 402).factor, 402 / 320)
        // Then the words alone, as far as controls can hold them.
        XCTAssertEqual(PageScale(.accessibility1, width: 402).words, 1.5 / (402 / 320), accuracy: 0.001)
        XCTAssertEqual(PageScale(.accessibility5, width: 402).words, 1.35)
        XCTAssertEqual(PageScale(.accessibility5, width: 1024).factor, 2)
        XCTAssertEqual(PageScale(.accessibility5, width: 320).factor, 1)
        XCTAssertEqual(PageScale(.accessibility5, width: 0).factor, 1)
    }

    @MainActor
    func testPageScaleRewritesTheViewportAPageAskedFor() async throws {
        let view = WKWebView()
        view.loadHTMLString(#"<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">"#, baseURL: nil)
        let read = #"document.querySelector('meta')?.content ?? ''"#
        for _ in 0..<100 where (try? await view.evaluateJavaScript(read) as? String)?.isEmpty != false {
            try await Task.sleep(for: .milliseconds(50))
        }
        _ = try? await view.evaluateJavaScript(PageScale(.xxLarge, width: 402).script)
        let large = try await view.evaluateJavaScript(read) as? String
        XCTAssertEqual(large, "width=335,initial-scale=1.2,viewport-fit=cover")
        _ = try? await view.evaluateJavaScript(PageScale(.large, width: 402).script)
        let standard = try await view.evaluateJavaScript(read) as? String
        XCTAssertEqual(standard, "width=device-width,initial-scale=1.0,viewport-fit=cover")
    }

    @MainActor
    func testPagesAreKeptApartByAccountAndForgottenAtSignOut() async throws {
        let directory = URL.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let vault = try DeviceVault(directory: directory)
        func pages() throws -> WebLibrary {
            let enrollment = Enrollment(generation: UUID(), address: app.address, device: "phone")
            let client = DeviceClient(enrollment: enrollment, audience: .app, vault: vault)
            return try XCTUnwrap(WebLibrary(client, library: LibrarySession(home: HomeManager(client))))
        }
        let first = try pages(), second = try pages()
        let store = first.view.configuration.websiteDataStore
        XCTAssertNotEqual(store.identifier, second.view.configuration.websiteDataStore.identifier)
        let cookie = try XCTUnwrap(HTTPCookie(properties: [.name: "a", .value: "b", .domain: "example.org", .path: "/"]))
        await store.httpCookieStore.setCookie(cookie)
        let kept = await store.httpCookieStore.allCookies()
        XCTAssertEqual(kept.count, 1)
        await first.close().value
        let left = await store.httpCookieStore.allCookies()
        XCTAssertEqual(left.count, 0)
    }

    func testBundledTypeIsAvailable() {
        for name in [BrandType.headline, BrandType.headlineItalic, BrandType.label] {
            XCTAssertNotNil(UIFont(name: name, size: 17), name)
        }
        XCTAssertFalse(UIFont.fontNames(forFamilyName: "Schibsted Grotesk").isEmpty)
    }
}
