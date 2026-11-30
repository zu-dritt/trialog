import XCTest
@testable import Trialog

/// The app opens the phone page (/m), and a hub without one (older than v0.4) its own page at /.
final class HubViewTests: XCTestCase {
    let hub = URL(string: "https://hub.example.com/")!

    func testTheAppOpensThePhonePage() {
        XCTAssertEqual(HubView.phoneURL(hub).absoluteString, "https://hub.example.com/m")
        XCTAssertEqual(HubView.phoneURL(URL(string: "http://localhost:3000/")!).absoluteString, "http://localhost:3000/m")
    }

    func testThePhonePageIsKnownByItsPath() {
        XCTAssertTrue(HubView.isPhonePage(URL(string: "https://hub.example.com/m")))
        XCTAssertTrue(HubView.isPhonePage(URL(string: "https://hub.example.com/m/")))
        XCTAssertTrue(HubView.isPhonePage(URL(string: "https://hub.example.com/m?tab=chat&msg=42")))
        XCTAssertFalse(HubView.isPhonePage(URL(string: "https://hub.example.com/")))
        XCTAssertFalse(HubView.isPhonePage(URL(string: "https://hub.example.com/roadmap")))
        XCTAssertFalse(HubView.isPhonePage(URL(string: "https://hub.example.com/mail")))
        XCTAssertFalse(HubView.isPhonePage(nil))
    }

    func testAHubWithoutThePhonePageOpensItsOwnPage() {
        XCTAssertEqual(HubView.fallback(for: URL(string: "https://hub.example.com/m"), status: 404, hub: hub), hub)
    }

    func testOnlyA404OfThePhonePageFallsBack() {
        XCTAssertNil(HubView.fallback(for: URL(string: "https://hub.example.com/m"), status: 200, hub: hub))
        XCTAssertNil(HubView.fallback(for: URL(string: "https://hub.example.com/m"), status: 500, hub: hub), "a broken hub shows its error, not another page")
        XCTAssertNil(HubView.fallback(for: URL(string: "https://hub.example.com/roadmap"), status: 404, hub: hub))
        XCTAssertNil(HubView.fallback(for: URL(string: "https://other.example.com/m"), status: 404, hub: hub))
        XCTAssertNil(HubView.fallback(for: nil, status: 404, hub: hub))
    }
}
