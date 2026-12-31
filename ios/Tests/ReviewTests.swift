import XCTest
@testable import Jigsmith

final class ReviewTests: XCTestCase {
    func testReviewCannotBeTruncatedByDelimiterInValue() {
        let raw = #"{"entry":{"memo":" = { · {value}}"}}"#
        for prefix in ["Show key = ", "+5 amount · "] {
            let (title, body) = AccessRule.split(prefix + raw)
            XCTAssertEqual(title, String(prefix.dropLast(3)))
            XCTAssertEqual(body, raw)
        }
    }

    func testReviewShowsTheActualRecordFilterAndAppendConstants() throws {
        func details(_ raw: String) throws -> AccessRule.Selection {
            try JSONDecoder().decode(AccessRule.Selection.self, from: Data(raw.utf8))
        }
        let selection = try details(#"{"key":"shelf","path":["books"],"field":"read","where":{"status":"reading","current":true}}"#)
        XCTAssertEqual(selection.location, "shelf › books › read")
        XCTAssertEqual(selection.filter, #"current = true, status = "reading""#)
        XCTAssertNil(selection.addedFields)

        let append = try details(#"{"op":"append","target":"events","entry":{"label":"true, x = 3","amount":5},"limit":40}"#)
        XCTAssertEqual(append.addedFields, #"amount = 5, label = "true, x = 3""#)
        XCTAssertEqual(append.limit, 40)
        XCTAssertNil(append.filter)
        XCTAssertThrowsError(try details(#"{"where":{"future":{"unknown":1}}}"#))
    }
}
