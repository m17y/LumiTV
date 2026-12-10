#if os(iOS)
import UIKit
import XCTest
@testable import Panda

final class PandaFullscreenTests: XCTestCase {
  @MainActor
  func testFullscreenUsesLandscapeAndRestoresBrowsingOrientations() {
    let controller = WebShellViewController()
    let browsing: UIInterfaceOrientationMask = UIDevice.current.userInterfaceIdiom == .pad ? .all : .portrait
    XCTAssertEqual(controller.supportedInterfaceOrientations, browsing)

    controller.setFullscreen(true)
    XCTAssertEqual(controller.supportedInterfaceOrientations, .landscape)
    XCTAssertTrue(controller.prefersStatusBarHidden)

    controller.setFullscreen(false)
    XCTAssertEqual(controller.supportedInterfaceOrientations, browsing)
    XCTAssertFalse(controller.prefersStatusBarHidden)
  }
}
#endif
