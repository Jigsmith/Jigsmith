import Foundation
import XCTest
@testable import Jigsmith

final class TemplateTests: XCTestCase {
    @MainActor
    func testExpiredTemplateRequestCannotResetAnotherSignIn() async throws {
        let directory = URL.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let vault = try DeviceVault(directory: directory)
        func signIn() -> DeviceClient {
            let enrollment = Enrollment(generation: UUID(), address: "https://example.test", device: "same")
            return DeviceClient(enrollment: enrollment, audience: .app, vault: vault)
        }
        let previous = signIn()
        let current = signIn()
        try JSONEncoder().encode(SharedDocument(enrollment: current.enrollment))
            .write(to: directory.appending(component: "account.json"))
        let library = LibrarySession(home: HomeManager(current))
        library.sheet = .templates
        let templates = TemplateModel(client: previous, library: library)
        // The vault rejects the superseded request before Keychain or the network.
        await templates.load()
        XCTAssertEqual(templates.problem, MobileError.expired.localizedDescription)
        XCTAssertEqual(library.client?.enrollment, current.enrollment)
        XCTAssertEqual(library.sheet, .templates)
        XCTAssertNil(library.message)
        XCTAssertEqual(try vault.current(), current.enrollment)
    }
}
