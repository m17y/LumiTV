import Compression
import Network
import XCTest
#if os(iOS)
@testable import Lumi
#endif

final class LumiShellTests: XCTestCase {
  private let testKey = "lumi-unit-key-0123456789"
  private var tempDir: URL!
  private var server: LocalProxyServer!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("lumi-shell-tests-\(UUID().uuidString)")
    let webDir = tempDir.appendingPathComponent("web")
    let storageDir = tempDir.appendingPathComponent("storage")
    try FileManager.default.createDirectory(at: webDir, withIntermediateDirectories: true)
    try "<!doctype html><title>Lumi</title>".write(
      to: webDir.appendingPathComponent("index.html"),
      atomically: true,
      encoding: .utf8
    )
    server = LocalProxyServer(
      webRoot: webDir,
      storageRoot: storageDir,
      platformName: "ios",
      appVersion: "1.2.1",
      sessionSecret: testKey
    )
    _ = try server.start()
  }

  override func tearDownWithError() throws {
    server?.stop()
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  func testConfigAndStaticServing() throws {
    let configURL = URL(string: "\(server.origin)/__lumi/config.json")!
    let (data, resp) = try syncRequest(URLRequest(url: configURL))
    XCTAssertEqual(resp.statusCode, 200)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    XCTAssertEqual(json["platform"] as? String, "ios")
    XCTAssertEqual(json["version"] as? String, "1.2.1")
    XCTAssertEqual(json["token"] as? String, testKey)

    let indexURL = URL(string: "\(server.origin)/")!
    let (htmlData, htmlResp) = try syncRequest(URLRequest(url: indexURL))
    XCTAssertEqual(htmlResp.statusCode, 200)
    XCTAssertTrue(String(data: htmlData, encoding: .utf8)?.contains("<title>Lumi</title>") == true)
  }

  func testPublicRoutesRejectLocalNetworkDestinations() throws {
    let localURL = try XCTUnwrap(URL(string: server.origin + "/index.html"))
    XCTAssertFalse(LocalProxyServer.isPublicRouteURL(localURL))
    var request = URLRequest(url: try XCTUnwrap(URL(string: server.origin + "/__lumi/fetch")))
    request.httpMethod = "POST"
    request.setValue(testKey, forHTTPHeaderField: "X-Lumi-Token")
    request.httpBody = try JSONSerialization.data(withJSONObject: ["url": localURL.absoluteString, "publicOnly": true])
    let (_, response) = try syncRequest(request)
    XCTAssertEqual(response.statusCode, 200)
    XCTAssertEqual(response.value(forHTTPHeaderField: "X-Upstream-Status"), "0")

    XCTAssertFalse(PublicRouteProxy.isAllowedURL(try XCTUnwrap(URL(string: "http://198.18.0.1/api"))))
    let fakeIp = NWEndpoint.Host.ipv4(try XCTUnwrap(IPv4Address("198.18.0.42")))
    XCTAssertThrowsError(try PublicRouteProxy.validatedAddresses([fakeIp], allowFakeIp: false))
    XCTAssertEqual(try PublicRouteProxy.validatedAddresses([fakeIp], allowFakeIp: true), [fakeIp])
    let privateIp = NWEndpoint.Host.ipv4(try XCTUnwrap(IPv4Address("192.168.1.1")))
    XCTAssertThrowsError(try PublicRouteProxy.validatedAddresses([privateIp], allowFakeIp: true))
    let nat64Public = NWEndpoint.Host.ipv6(try XCTUnwrap(IPv6Address("64:ff9b::223.5.5.5")))
    XCTAssertEqual(try PublicRouteProxy.validatedAddresses([nat64Public], allowFakeIp: false), [nat64Public])
    let nat64Private = NWEndpoint.Host.ipv6(try XCTUnwrap(IPv6Address("64:ff9b::192.168.1.1")))
    XCTAssertThrowsError(try PublicRouteProxy.validatedAddresses([nat64Private], allowFakeIp: true))
  }

  func testUnauthorizedRequestsAreRejected() throws {
    var req = URLRequest(url: URL(string: "\(server.origin)/__lumi/storage/user-state")!)
    req.httpMethod = "GET"
    let (_, resp) = try syncRequest(req)
    XCTAssertEqual(resp.statusCode, 401)
  }

  func testStorageRoundTripAndInvalidKeyRejection() throws {
    let payload = Data("{\"favorites\":[\"db-1292052\"]}".utf8)
    var getReq = URLRequest(url: URL(string: "\(server.origin)/__lumi/storage/user-state")!)
    getReq.setValue(testKey, forHTTPHeaderField: "X-Lumi-Token")
    let (_, missingResp) = try syncRequest(getReq)
    XCTAssertEqual(missingResp.statusCode, 404)

    var putReq = URLRequest(url: URL(string: "\(server.origin)/__lumi/storage/user-state")!)
    putReq.httpMethod = "PUT"
    putReq.setValue(testKey, forHTTPHeaderField: "X-Lumi-Token")
    putReq.httpBody = payload
    let (_, putResp) = try syncRequest(putReq)
    XCTAssertEqual(putResp.statusCode, 204)

    let (getData, getResp) = try syncRequest(getReq)
    XCTAssertEqual(getResp.statusCode, 200)
    XCTAssertEqual(getData, payload)

    let replacement = Data("{\"favorites\":[]}".utf8)
    putReq.httpBody = replacement
    let (_, replacementResp) = try syncRequest(putReq)
    XCTAssertEqual(replacementResp.statusCode, 204)
    let (reloaded, reloadedResp) = try syncRequest(getReq)
    XCTAssertEqual(reloadedResp.statusCode, 200)
    XCTAssertEqual(reloaded, replacement)

    var badReq = URLRequest(url: URL(string: "\(server.origin)/__lumi/storage/..%2Fescape")!)
    badReq.setValue(testKey, forHTTPHeaderField: "X-Lumi-Token")
    let (_, badResp) = try syncRequest(badReq)
    XCTAssertEqual(badResp.statusCode, 400)
  }

  func testStorageReadAndWriteErrors() throws {
    let target = tempDir.appendingPathComponent("storage/user-state.json")
    try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
    let marker = target.appendingPathComponent("marker")
    let original = Data("preserved".utf8)
    try original.write(to: marker)

    var request = URLRequest(url: URL(string: "\(server.origin)/__lumi/storage/user-state")!)
    request.setValue(testKey, forHTTPHeaderField: "X-Lumi-Token")
    let (_, readResp) = try syncRequest(request)
    XCTAssertEqual(readResp.statusCode, 500)
    request.httpMethod = "PUT"
    request.httpBody = Data("{}".utf8)
    let (_, writeResp) = try syncRequest(request)
    XCTAssertEqual(writeResp.statusCode, 500)
    XCTAssertEqual(try Data(contentsOf: marker), original)
  }

  func testPlaylistRegistrationAndRetrieval() throws {
    let m3u8 = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.0,\nhttp://127.0.0.1/seg.ts\n#EXT-X-ENDLIST\n"
    var postReq = URLRequest(url: URL(string: "\(server.origin)/__lumi/playlist")!)
    postReq.httpMethod = "POST"
    postReq.setValue(testKey, forHTTPHeaderField: "X-Lumi-Token")
    postReq.httpBody = Data(m3u8.utf8)
    let (postData, postResp) = try syncRequest(postReq)
    XCTAssertEqual(postResp.statusCode, 200)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: postData) as? [String: String])
    let id = try XCTUnwrap(json["id"])

    let getURL = URL(string: "\(server.origin)/__lumi/playlist/\(testKey)/\(id).m3u8")!
    let (m3u8Data, m3u8Resp) = try syncRequest(URLRequest(url: getURL))
    XCTAssertEqual(m3u8Resp.statusCode, 200)
    XCTAssertEqual(m3u8Resp.value(forHTTPHeaderField: "Access-Control-Allow-Origin"), "*")
    XCTAssertEqual(String(data: m3u8Data, encoding: .utf8), m3u8)
  }

  func testAirPlayRelayServesOnlyPreparedMediaAndRevokesItOnStop() throws {
    func encoded(_ address: String) -> String {
      Data(address.utf8).base64EncodedString().replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    let segment = "\(server.origin)/__lumi/seg/\(testKey)?u=\(encoded(server.origin + "/index.html"))"
    let playlist = """
      #EXTM3U
      #EXT-X-KEY:METHOD=AES-128,URI="\(segment)"
      #EXTINF:4.0,
      \(segment)
      #EXT-X-ENDLIST
      """
    func register(_ text: String) throws -> String {
      var registration = URLRequest(url: try XCTUnwrap(URL(string: "\(server.origin)/__lumi/playlist")))
      registration.httpMethod = "POST"
      registration.setValue(testKey, forHTTPHeaderField: "X-Lumi-Token")
      registration.httpBody = Data(text.utf8)
      let (data, registered) = try syncRequest(registration)
      XCTAssertEqual(registered.statusCode, 200)
      let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: String])
      let playlistID = try XCTUnwrap(json["id"])
      return "\(server.origin)/__lumi/playlist/\(testKey)/\(playlistID).m3u8"
    }
    let variant = try register(playlist)
    let audio = try register("#EXTM3U\n#EXTINF:4.0,\n\(segment)\n#EXT-X-ENDLIST")
    let playback = try register("""
      #EXTM3U
      #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Stereo",URI="\(audio)"
      #EXT-X-STREAM-INF:BANDWIDTH=100000,AUDIO="a"
      \(variant)
      """)
    let relay = try server.prepareAirPlay(url: playback, format: "hls", localAddress: .loopback)
    let address = try XCTUnwrap(URL(string: relay.url))

    let (body, response) = try syncRequest(URLRequest(url: address))
    XCTAssertEqual(response.statusCode, 200)
    let master = try XCTUnwrap(String(data: body, encoding: .utf8))
    XCTAssertFalse(master.contains(testKey))
    XCTAssertFalse(master.contains(server.origin))
    let variantPath = try XCTUnwrap(master.split(separator: "\n").first { $0.hasPrefix("/play/") })
    let manifestURL = try XCTUnwrap(URL(string: String(variantPath), relativeTo: address))
    let manifest = try XCTUnwrap(String(data: try syncRequest(URLRequest(url: manifestURL)).0, encoding: .utf8))
    let resourcePath = try XCTUnwrap(manifest.split(separator: "\n").first { $0.hasPrefix("/play/") })
    XCTAssertTrue(manifest.contains("URI=\"\(resourcePath)\""))
    let audioLine = try XCTUnwrap(master.split(separator: "\n").first { $0.hasPrefix("#EXT-X-MEDIA:") })
    let audioPath = try XCTUnwrap(String(audioLine).components(separatedBy: "URI=\"").last?.split(separator: "\"").first)
    let audioURL = try XCTUnwrap(URL(string: String(audioPath), relativeTo: address))
    let audioManifest = try XCTUnwrap(String(data: try syncRequest(URLRequest(url: audioURL)).0, encoding: .utf8))
    XCTAssertTrue(audioManifest.contains(String(resourcePath)))
    let resource = try XCTUnwrap(URL(string: String(resourcePath), relativeTo: address))
    let (video, mediaResponse) = try syncRequest(URLRequest(url: resource))
    XCTAssertEqual(mediaResponse.statusCode, 200)
    XCTAssertEqual(String(data: video, encoding: .utf8), "<!doctype html><title>Lumi</title>")

    var rangeRequest = URLRequest(url: resource)
    rangeRequest.setValue("bytes=2-8", forHTTPHeaderField: "Range")
    let (slice, sliceResponse) = try syncRequest(rangeRequest)
    XCTAssertEqual(sliceResponse.statusCode, 206)
    XCTAssertEqual(sliceResponse.value(forHTTPHeaderField: "Content-Range"), "bytes 2-8/\(video.count)")
    XCTAssertEqual(String(data: slice, encoding: .utf8), "doctype")

    var head = URLRequest(url: address)
    head.httpMethod = "HEAD"
    let (headBody, headResponse) = try syncRequest(head)
    XCTAssertTrue(headBody.isEmpty)
    XCTAssertEqual(headResponse.value(forHTTPHeaderField: "Content-Length"), String(body.count))
    let config = try XCTUnwrap(URL(string: "/__lumi/config.json", relativeTo: address))
    XCTAssertEqual(try syncRequest(URLRequest(url: config)).1.statusCode, 404)
    XCTAssertThrowsError(try server.prepareAirPlay(url: "\(server.origin)/index.html", format: "mp4", localAddress: .loopback))

    var stop = URLRequest(url: try XCTUnwrap(URL(string: "\(server.origin)/__lumi/cast/stop")))
    stop.httpMethod = "POST"
    stop.httpBody = try JSONSerialization.data(withJSONObject: ["id": relay.id])
    XCTAssertEqual(try syncRequest(stop).1.statusCode, 401)
    stop.setValue(testKey, forHTTPHeaderField: "X-Lumi-Token")
    XCTAssertEqual(try syncRequest(stop).1.statusCode, 200)
    var closed = URLRequest(url: address, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
    closed.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
    XCTAssertThrowsError(try syncRequest(closed))
  }

  func testNativeBrotliDecompressionRoundTrip() throws {
    let original = Data(String(repeating: "<d>Lumi 弹幕测试</d>", count: 40).utf8)
    let compressed = try compressBrotli(original)
    let decompressed = LocalProxyServer.decompressBrotli(compressed)
    XCTAssertEqual(decompressed, original)
  }

  private func compressBrotli(_ input: Data) throws -> Data {
    let dstCapacity = max(4096, input.count * 2)
    let dst = UnsafeMutablePointer<UInt8>.allocate(capacity: dstCapacity)
    defer { dst.deallocate() }
    let encodedSize = input.withUnsafeBytes { rawBuf -> Int in
      guard let srcBase = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return 0 }
      return compression_encode_buffer(dst, dstCapacity, srcBase, input.count, nil, COMPRESSION_BROTLI)
    }
    XCTAssertGreaterThan(encodedSize, 0)
    return Data(bytes: dst, count: encodedSize)
  }

  private func syncRequest(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
    let exp = expectation(description: "HTTP request")
    var outData = Data()
    var outResp: HTTPURLResponse?
    var outErr: Error?
    URLSession.shared.dataTask(with: request) { data, response, error in
      outData = data ?? Data()
      outResp = response as? HTTPURLResponse
      outErr = error
      exp.fulfill()
    }.resume()
    // CI 模拟器的本地网络栈初始化较慢（日志常见 SO_NECP_LISTENUUID 失败），
    // 5 秒会让回环请求随机超时，放宽到 15 秒只影响失败路径的等待时长。
    wait(for: [exp], timeout: 15)
    if let outErr { throw outErr }
    return (outData, try XCTUnwrap(outResp))
  }

  func testOrderedAddressesKeepsIPv6FirstOnlyWhenIPv6Answered() {
    let v4 = NWEndpoint.Host.ipv4(IPv4Address("104.21.60.130")!)
    let v6 = NWEndpoint.Host.ipv6(IPv6Address("2606:4700:3037::ac43:c4d7")!)
    let resolver = [v6, v4]
    XCTAssertEqual(orderedAddresses(resolver, preferIPv6: true), resolver)
    XCTAssertEqual(orderedAddresses(resolver, preferIPv6: false), [v4, v6])
  }

  func testOrderedAddressesNeverDropsOrDuplicatesAnAddress() {
    let v4a = NWEndpoint.Host.ipv4(IPv4Address("104.21.60.130")!)
    let v4b = NWEndpoint.Host.ipv4(IPv4Address("172.67.196.215")!)
    let v6a = NWEndpoint.Host.ipv6(IPv6Address("2606:4700:3037::ac43:c4d7")!)
    let v6b = NWEndpoint.Host.ipv6(IPv6Address("2606:4700:3033::6815:4519")!)
    let resolver = [v6a, v4a, v6b, v4b]
    for preferIPv6 in [true, false] {
      let ordered = orderedAddresses(resolver, preferIPv6: preferIPv6)
      XCTAssertEqual(ordered.count, resolver.count)
      XCTAssertEqual(Set(ordered.map { "\($0)" }), Set(resolver.map { "\($0)" }))
    }
  }

  func testOrderedAddressesLeavesASingleFamilyUntouched() {
    let onlyV4 = [NWEndpoint.Host.ipv4(IPv4Address("104.21.60.130")!), NWEndpoint.Host.ipv4(IPv4Address("172.67.196.215")!)]
    XCTAssertEqual(orderedAddresses(onlyV4, preferIPv6: false), onlyV4)
  }

  func testAddressFamilyHonoursTheTestSeam() {
    AddressFamily.override = true
    XCTAssertTrue(AddressFamily.prefersIPv6())
    AddressFamily.override = false
    XCTAssertFalse(AddressFamily.prefersIPv6())
    AddressFamily.override = nil
  }
}
