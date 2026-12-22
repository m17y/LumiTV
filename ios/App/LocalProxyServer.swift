import Compression
import Darwin
import Foundation
import Network
import Security

private struct AirPlayMedia {
  let id: String
  let path: String
  let playlists: [String: Data]
  let resources: [String: [String: String]]
}

private final class AirPlayRelay {
  let media: AirPlayMedia
  let listener: NWListener
  private let lock = NSLock()
  private var connections: [ObjectIdentifier: NWConnection] = [:]
  private var closed = false

  init(media: AirPlayMedia, listener: NWListener) {
    self.media = media
    self.listener = listener
  }

  func accept(_ connection: NWConnection) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard !closed, connections.count < 16 else { return false }
    let key = ObjectIdentifier(connection)
    connections[key] = connection
    connection.stateUpdateHandler = { [weak self] state in
      switch state {
      case .cancelled, .failed:
        self?.release(key)
      default:
        break
      }
    }
    return true
  }

  private func release(_ key: ObjectIdentifier) {
    lock.lock()
    connections[key] = nil
    lock.unlock()
  }

  func stop() {
    lock.lock()
    closed = true
    let remaining = Array(connections.values)
    connections.removeAll()
    lock.unlock()
    listener.cancel()
    remaining.forEach { $0.cancel() }
  }
}

struct NativeActionEvent {
  let name: String
  let payload: [String: Any]
}

private final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}

final class LocalProxyServer {
  let sessionSecret: String
  let platformName: String
  let appVersion: String
  let webRoot: URL
  let storageRoot: URL

  var onNativeAction: ((NativeActionEvent) -> Void)?

  private var listener: NWListener?
  private let queue = DispatchQueue(label: "com.liuying.ios.proxy", qos: .userInitiated, attributes: .concurrent)
  private let stateLock = NSLock()
  private let airPlayLock = NSLock()
  private var airPlay: AirPlayRelay?
  private var playlists: [String: String] = [:]
  private var playlistOrder: [String] = []
  private let maxPlaylists = 32
  private let noRedirectDelegate = NoRedirectSessionDelegate()
  private let publicRoutes: PublicRouteProxy
  private var publicTextSession: URLSession?
  private var publicMediaSession: URLSession?
  private let airPlayMediaSession: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.timeoutIntervalForRequest = 30
    config.timeoutIntervalForResource = 3600
    config.httpAdditionalHeaders = ["Accept-Encoding": "identity"]
    return URLSession(configuration: config)
  }()
  private lazy var redirectSession: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.urlCache = nil
    config.timeoutIntervalForRequest = 20
    config.timeoutIntervalForResource = 45
    return URLSession(configuration: config)
  }()
  private lazy var noRedirectSession: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.urlCache = nil
    config.timeoutIntervalForRequest = 20
    config.timeoutIntervalForResource = 45
    return URLSession(configuration: config, delegate: noRedirectDelegate, delegateQueue: nil)
  }()

  private(set) var port: UInt16 = 0

  var origin: String {
    "http://127.0.0.1:\(port)"
  }

  init(
    webRoot: URL,
    storageRoot: URL,
    platformName: String,
    appVersion: String,
    sessionSecret: String = LocalProxyServer.generateSecret(),
    publicRoutes: PublicRouteProxy = PublicRouteProxy()
  ) {
    self.webRoot = webRoot.standardizedFileURL
    self.storageRoot = storageRoot.standardizedFileURL
    self.platformName = platformName
    self.appVersion = appVersion
    self.sessionSecret = sessionSecret
    self.publicRoutes = publicRoutes
    try? FileManager.default.createDirectory(at: self.storageRoot, withIntermediateDirectories: true)
  }

  deinit {
    stop()
  }

  @discardableResult
  func start() throws -> UInt16 {
    if port != 0, listener != nil { return port }
    try publicRoutes.start()
    publicTextSession = publicRoutes.makeSession(resourceTimeout: 15)
    publicMediaSession = publicRoutes.makeSession(resourceTimeout: 3600)
    // 模拟器和拥挤的 CI 机器上，监听器偶尔会先停在 .waiting 再走到 .ready，
    // 一次 5 秒的等待太短——失败一次就把整轮测试炸掉。这里给它更长的窗口，
    // 并在一张监听器始终起不来时换一张重试。
    var lastError: Error?
    for attempt in 0..<3 {
      let params = NWParameters.tcp
      params.allowLocalEndpointReuse = true
      params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)

      let nwListener = try NWListener(using: params)
      let readySem = DispatchSemaphore(value: 0)
      // 只认第一次终结信号：.ready 之后不会再被 .failed 改掉。
      var settled = false
      var startError: Error?
      // .waiting 只是还没拿到可用的网络路径，监听器仍然可能变成就绪；不能当失败处理。
      nwListener.stateUpdateHandler = { [weak self] state in
        switch state {
        case .ready:
          if let actualPort = nwListener.port?.rawValue {
            self?.port = actualPort
          }
          guard !settled else { return }
          settled = true
          readySem.signal()
        case .failed(let error):
          guard !settled else { return }
          settled = true
          startError = error
          readySem.signal()
        default:
          break
        }
      }

      nwListener.newConnectionHandler = { [weak self] connection in
        self?.handleConnection(connection)
      }

      self.listener = nwListener
      nwListener.start(queue: queue)

      // 第一次多给点余量；最后一轮再放宽，覆盖模拟器冷启动的情况。
      _ = readySem.wait(timeout: .now() + (attempt == 2 ? 15 : 8))
      if let err = startError {
        lastError = err
      } else if port != 0 {
        return port
      } else {
        lastError = NSError(domain: "LocalProxyServer", code: -1, userInfo: [NSLocalizedDescriptionKey: "Timed out starting loopback proxy"])
      }
      nwListener.cancel()
      self.listener = nil
      port = 0
    }
    publicRoutes.stop()
    publicTextSession?.invalidateAndCancel()
    publicMediaSession?.invalidateAndCancel()
    publicTextSession = nil
    publicMediaSession = nil
    throw lastError ?? NSError(domain: "LocalProxyServer", code: -1, userInfo: [NSLocalizedDescriptionKey: "Timed out starting loopback proxy"])
  }

  func stop() {
    listener?.cancel()
    listener = nil
    port = 0
    publicTextSession?.invalidateAndCancel()
    publicMediaSession?.invalidateAndCancel()
    publicTextSession = nil
    publicMediaSession = nil
    publicRoutes.stop()
    stopAirPlay()
  }

  // MARK: - Connection & HTTP Parsing

  private func handleConnection(_ connection: NWConnection) {
    connection.start(queue: queue)
    readRequest(on: connection, buffer: Data(), expectedTotal: nil)
  }

  private func readRequest(on connection: NWConnection, buffer: Data, expectedTotal: Int?, airPlay: AirPlayMedia? = nil) {
    let maxRequestBytes = airPlay == nil ? 8 * 1024 * 1024 : 16 * 1024
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
      guard let self else {
        connection.cancel()
        return
      }
      if error != nil {
        connection.cancel()
        return
      }
      var next = buffer
      if let chunk = data, !chunk.isEmpty {
        next.append(chunk)
      }
      if next.count > maxRequestBytes {
        self.sendResponse(connection, status: 413, headers: ["Content-Type": "text/plain"], body: Data("Payload Too Large".utf8))
        return
      }

      var total = expectedTotal
      if total == nil, let sepRange = next.range(of: Data("\r\n\r\n".utf8)) {
        let headerData = next.subdata(in: 0..<sepRange.lowerBound)
        let contentLength = max(0, self.parseContentLength(headerData))
        guard contentLength <= maxRequestBytes - sepRange.upperBound else {
          self.sendResponse(connection, status: 413, headers: [:], body: Data())
          return
        }
        total = sepRange.upperBound + contentLength
      }

      if let required = total, next.count >= required {
        let fullData = next.prefix(required)
        self.dispatchRawHTTP(Data(fullData), on: connection, airPlay: airPlay)
        return
      }

      if isComplete {
        if !next.isEmpty {
          self.dispatchRawHTTP(next, on: connection, airPlay: airPlay)
        } else {
          connection.cancel()
        }
        return
      }

      self.readRequest(on: connection, buffer: next, expectedTotal: total, airPlay: airPlay)
    }
  }

  private func parseContentLength(_ headerData: Data) -> Int {
    guard let text = String(data: headerData, encoding: .utf8) else { return 0 }
    for line in text.split(separator: "\r\n").dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { continue }
      let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
      if name == "content-length" {
        let raw = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        return Int(raw) ?? 0
      }
    }
    return 0
  }

  private struct ParsedHTTPRequest {
    let method: String
    let target: String
    let path: String
    let queryItems: [String: String]
    let headers: [String: String]
    let body: Data
  }

  private func dispatchRawHTTP(_ raw: Data, on connection: NWConnection, airPlay: AirPlayMedia?) {
    guard let req = parseHTTPRequest(raw) else {
      sendResponse(connection, status: 400, headers: ["Content-Type": "text/plain"], body: Data("Bad Request".utf8))
      return
    }
    if let airPlay {
      serveAirPlay(req, media: airPlay, on: connection)
      return
    }

    if req.method == "OPTIONS" {
      sendResponse(connection, status: 204, headers: corsHeaders(), body: Data())
      return
    }

    if req.path == "/__lumi/config.json" && req.method == "GET" {
      handleConfig(on: connection)
      return
    }
    if req.path == "/__lumi/fetch" && req.method == "POST" {
      guard isAuthorizedHeader(req) else {
        sendResponse(connection, status: 401, headers: ["Content-Type": "text/plain"], body: Data("Unauthorized".utf8))
        return
      }
      handleProxyFetch(req, on: connection)
      return
    }
    if req.path.hasPrefix("/__lumi/img/") && req.method == "GET" {
      let tokenPart = String(req.path.dropFirst("/__lumi/img/".count))
      guard tokenPart == sessionSecret else {
        sendResponse(connection, status: 401, headers: ["Content-Type": "text/plain"], body: Data("Unauthorized".utf8))
        return
      }
      handleImageProxy(req, on: connection)
      return
    }
    if req.path == "/__lumi/playlist" && req.method == "POST" {
      guard isAuthorizedHeader(req) else {
        sendResponse(connection, status: 401, headers: ["Content-Type": "text/plain"], body: Data("Unauthorized".utf8))
        return
      }
      handleRegisterPlaylist(req, on: connection)
      return
    }
    if req.path.hasPrefix("/__lumi/playlist/") && req.method == "GET" {
      handleGetPlaylist(req, on: connection)
      return
    }
    if req.path.hasPrefix("/__lumi/seg/") && req.method == "GET" {
      let tokenPart = String(req.path.dropFirst("/__lumi/seg/".count))
      guard tokenPart == sessionSecret else {
        sendResponse(connection, status: 401, headers: ["Content-Type": "text/plain"], body: Data("Unauthorized".utf8))
        return
      }
      handleSegmentProxy(req, on: connection)
      return
    }
    if req.path.hasPrefix("/__lumi/hongguo/") {
      handleHongguoFile(req, on: connection)
      return
    }
    if req.path.hasPrefix("/__lumi/storage/") {
      guard isAuthorizedHeader(req) else {
        sendResponse(connection, status: 401, headers: ["Content-Type": "text/plain"], body: Data("Unauthorized".utf8))
        return
      }
      handleStorage(req, on: connection)
      return
    }
    if req.path.hasPrefix("/__lumi/native/") && req.method == "POST" {
      guard isAuthorizedHeader(req) else {
        sendResponse(connection, status: 401, headers: ["Content-Type": "text/plain"], body: Data("Unauthorized".utf8))
        return
      }
      handleNativeAction(req, on: connection)
      return
    }
    if req.path.hasPrefix("/__lumi/cast/") && req.method == "POST" {
      guard isAuthorizedHeader(req) else {
        sendResponse(connection, status: 401, headers: [:], body: Data())
        return
      }
      handleAirPlay(req, on: connection)
      return
    }

    if req.method == "GET" || req.method == "HEAD" {
      handleStatic(req, on: connection)
      return
    }

    sendResponse(connection, status: 404, headers: ["Content-Type": "text/plain"], body: Data("Not Found".utf8))
  }

  private func parseHTTPRequest(_ raw: Data) -> ParsedHTTPRequest? {
    guard let sep = raw.range(of: Data("\r\n\r\n".utf8)),
          let headerText = String(data: raw.subdata(in: 0..<sep.lowerBound), encoding: .utf8)
    else { return nil }
    let lines = headerText.components(separatedBy: "\r\n")
    guard let first = lines.first else { return nil }
    let parts = first.split(separator: " ")
    guard parts.count >= 2 else { return nil }
    let method = String(parts[0]).uppercased()
    let target = String(parts[1])

    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { continue }
      let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
      let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      headers[name] = value
    }

    let components = URLComponents(string: "http://127.0.0.1" + target)
    let path = components?.path ?? target
    var queryItems: [String: String] = [:]
    for item in components?.queryItems ?? [] {
      queryItems[item.name] = item.value ?? ""
    }

    let body = raw.subdata(in: sep.upperBound..<raw.endIndex)
    return ParsedHTTPRequest(method: method, target: target, path: path, queryItems: queryItems, headers: headers, body: body)
  }

  private func isAuthorizedHeader(_ req: ParsedHTTPRequest) -> Bool {
    req.headers["x-lumi-token"] == sessionSecret
  }

  // MARK: - Route Handlers

  private func handleConfig(on connection: NWConnection) {
    let obj: [String: Any] = [
      "token": sessionSecret,
      "platform": platformName,
      "version": appVersion,
      "arch": "arm64",
      "origin": origin,
    ]
    let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
    sendResponse(connection, status: 200, headers: [
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    ], body: data)
  }

  private func handleProxyFetch(_ req: ParsedHTTPRequest, on connection: NWConnection) {
    guard let json = (try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any],
          let urlString = json["url"] as? String,
          let url = URL(string: urlString),
          let scheme = url.scheme?.lowercased(),
          scheme == "http" || scheme == "https"
    else {
      sendResponse(connection, status: 400, headers: ["Content-Type": "text/plain"], body: Data("Invalid URL".utf8))
      return
    }

    let method = (json["method"] as? String ?? "GET").uppercased()
    let customHeaders = json["headers"] as? [String: String] ?? [:]
    let bodyString = json["body"] as? String
    let bodyBase64 = json["bodyBase64"] as? String
    let timeoutMs = (json["timeoutMs"] as? Double) ?? Double(json["timeoutMs"] as? Int ?? 8500)
    let followRedirects = (json["followRedirects"] as? Bool) ?? true
    let decompress = (json["decompress"] as? String) ?? "auto"
    let publicOnly = json["publicOnly"] as? Bool == true

    var upstreamReq = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: max(1.0, timeoutMs / 1000.0))
    upstreamReq.httpMethod = method
    for (k, v) in customHeaders {
      if publicOnly && !Self.isPlaybackHeader(k, v) { continue }
      upstreamReq.setValue(v, forHTTPHeaderField: k)
    }
    if let bodyBase64, let decoded = Data(base64Encoded: bodyBase64) {
      // 红果签名接口的请求体是二进制；JSON 的 body 字段只能是字符串，所以另走 base64。
      upstreamReq.httpBody = decoded
    } else if let bodyString, !bodyString.isEmpty {
      upstreamReq.httpBody = Data(bodyString.utf8)
    }
    if publicOnly {
      guard method == "GET" || (method == "POST" && (upstreamReq.httpBody?.count ?? 0) <= 2 * 1024 * 1024) else {
        sendResponse(connection, status: 400, headers: [:], body: Data())
        return
      }
      handlePublicFetch(upstreamReq, followRedirects: followRedirects, on: connection)
      return
    }

    let session = followRedirects ? redirectSession : noRedirectSession
    let task = session.dataTask(with: upstreamReq) { [weak self] data, response, error in
      guard let self else {
        connection.cancel()
        return
      }
      if let error {
        self.sendResponse(connection, status: 200, headers: [
          "Content-Type": "text/plain; charset=utf-8",
          "X-Upstream-Status": "0",
          "X-Upstream-Url": urlString,
          "Cache-Control": "no-store",
        ], body: Data(error.localizedDescription.utf8))
        return
      }

      let httpResp = response as? HTTPURLResponse
      let status = httpResp?.statusCode ?? 200
      let finalUrl = httpResp?.url?.absoluteString ?? urlString

      var lowerHeaders: [String: String] = [:]
      if let all = httpResp?.allHeaderFields {
        for (rawKey, rawVal) in all {
          let k = String(describing: rawKey).lowercased()
          let v = String(describing: rawVal)
          lowerHeaders[k] = v
        }
      }
      let headersJsonData = (try? JSONSerialization.data(withJSONObject: lowerHeaders)) ?? Data("{}".utf8)
      let headersJson = String(data: headersJsonData, encoding: .utf8) ?? "{}"

      var payload = data ?? Data()
      if decompress == "br", !payload.isEmpty {
        if let decoded = Self.decompressBrotli(payload), !decoded.isEmpty {
          payload = decoded
        }
      }

      self.sendResponse(connection, status: 200, headers: [
        "Content-Type": "application/octet-stream",
        "X-Upstream-Status": String(status),
        "X-Upstream-Url": finalUrl,
        "X-Upstream-Headers": headersJson,
        "Cache-Control": "no-store",
      ], body: payload)
    }
    task.resume()
  }

  private func handlePublicFetch(_ request: URLRequest, followRedirects: Bool, on connection: NWConnection) {
    Task {
      do {
        let (bytes, response) = try await publicResponse(request, session: publicTextSession, followRedirects: followRedirects)
        defer { bytes.task.cancel() }
        let limit = 2 * 1024 * 1024
        guard response.expectedContentLength <= Int64(limit) else { throw URLError(.dataLengthExceedsMaximum) }
        var body = Data()
        for try await byte in bytes {
          guard body.count < limit else { throw URLError(.dataLengthExceedsMaximum) }
          body.append(byte)
        }
        sendResponse(connection, status: 200, headers: [
          "Content-Type": "application/octet-stream",
          "X-Upstream-Status": String(response.statusCode),
          "X-Upstream-Url": response.url?.absoluteString ?? request.url?.absoluteString ?? "",
          "Cache-Control": "no-store",
        ], body: body)
      } catch {
        sendResponse(connection, status: 200, headers: ["X-Upstream-Status": "0", "Cache-Control": "no-store"],
          body: Data("Upstream request failed".utf8))
      }
    }
  }

  private func publicResponse(
    _ request: URLRequest, session: URLSession?, followRedirects: Bool
  ) async throws -> (URLSession.AsyncBytes, HTTPURLResponse) {
    guard let session else { throw URLError(.networkConnectionLost) }
    return try await publicRoutes.response(request, session: session, followRedirects: followRedirects)
  }

  private func handleImageProxy(_ req: ParsedHTTPRequest, on connection: NWConnection) {
    guard let encoded = req.queryItems["u"],
          let rawUrl = Self.decodeBase64Url(encoded),
          let url = URL(string: rawUrl),
          let scheme = url.scheme?.lowercased(),
          scheme == "http" || scheme == "https"
    else {
      sendResponse(connection, status: 400, headers: ["Content-Type": "text/plain"], body: Data("Invalid image URL".utf8))
      return
    }

    var upstream = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 15)
    upstream.setValue("https://movie.douban.com/", forHTTPHeaderField: "Referer")
    upstream.setValue(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      forHTTPHeaderField: "User-Agent"
    )
    upstream.setValue("image/webp,image/apng,image/*,*/*;q=0.8", forHTTPHeaderField: "Accept")

    redirectSession.dataTask(with: upstream) { [weak self] data, response, error in
      guard let self else {
        connection.cancel()
        return
      }
      guard error == nil, let httpResp = response as? HTTPURLResponse, let data else {
        self.sendResponse(connection, status: 502, headers: ["Content-Type": "text/plain"], body: Data("Bad Gateway".utf8))
        return
      }
      let contentType = httpResp.value(forHTTPHeaderField: "Content-Type") ?? "image/jpeg"
      var headers = self.corsHeaders()
      headers["Content-Type"] = contentType
      headers["Cache-Control"] = "public, max-age=86400"
      self.sendResponse(connection, status: httpResp.statusCode, headers: headers, body: data)
    }.resume()
  }

  private func handleRegisterPlaylist(_ req: ParsedHTTPRequest, on connection: NWConnection) {
    guard let text = String(data: req.body, encoding: .utf8), !text.isEmpty else {
      sendResponse(connection, status: 400, headers: ["Content-Type": "text/plain"], body: Data("Empty playlist".utf8))
      return
    }
    let id = UUID().uuidString.lowercased()
    stateLock.lock()
    playlists[id] = text
    playlistOrder.append(id)
    while playlistOrder.count > maxPlaylists {
      let oldest = playlistOrder.removeFirst()
      playlists.removeValue(forKey: oldest)
    }
    stateLock.unlock()

    let body = Data("{\"id\":\"\(id)\"}".utf8)
    sendResponse(connection, status: 200, headers: [
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    ], body: body)
  }

  private func handleGetPlaylist(_ req: ParsedHTTPRequest, on connection: NWConnection) {
    let tail = String(req.path.dropFirst("/__lumi/playlist/".count))
    let parts = tail.split(separator: "/", maxSplits: 1)
    guard parts.count == 2, String(parts[0]) == sessionSecret else {
      sendResponse(connection, status: 401, headers: ["Content-Type": "text/plain"], body: Data("Unauthorized".utf8))
      return
    }
    var id = String(parts[1])
    if id.hasSuffix(".m3u8") { id = String(id.dropLast(5)) }

    stateLock.lock()
    let m3u8 = playlists[id]
    stateLock.unlock()

    guard let m3u8 else {
      sendResponse(connection, status: 404, headers: ["Content-Type": "text/plain"], body: Data("Not Found".utf8))
      return
    }
    var headers = corsHeaders()
    headers["Content-Type"] = "application/vnd.apple.mpegurl; charset=utf-8"
    headers["Cache-Control"] = "no-store"
    sendResponse(connection, status: 200, headers: headers, body: Data(m3u8.utf8))
  }

  private func handleAirPlay(_ req: ParsedHTTPRequest, on connection: NWConnection) {
    guard req.body.count <= 16384,
          let payload = (try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any] else {
      sendResponse(connection, status: 400, headers: [:], body: Data())
      return
    }
    if req.path == "/__lumi/cast/stop", let id = payload["id"] as? String {
      stopAirPlay(id: id)
      sendResponse(connection, status: 200, headers: ["Content-Type": "application/json"], body: Data("{}".utf8))
      return
    }
    guard req.path == "/__lumi/cast/prepare", let url = payload["url"] as? String,
          let format = payload["format"] as? String else {
      sendResponse(connection, status: 400, headers: [:], body: Data())
      return
    }
    do {
      let address = try prepareAirPlay(url: url, format: format)
      let data = try JSONSerialization.data(withJSONObject: ["id": address.id, "url": address.url])
      sendResponse(connection, status: 200, headers: ["Content-Type": "application/json"], body: data)
    } catch {
      sendResponse(connection, status: 502, headers: [:], body: Data())
    }
  }

  func prepareAirPlay(url: String, format: String, localAddress: IPv4Address? = nil) throws -> (id: String, url: String) {
    let media = try airPlayMedia(url: url, format: format)
    guard let address = localAddress ?? Self.lanAddress() else { throw URLError(.notConnectedToInternet) }
    let params = NWParameters.tcp
    params.requiredLocalEndpoint = .hostPort(host: .ipv4(address), port: .any)
    let listener = try NWListener(using: params)
    let relay = AirPlayRelay(media: media, listener: listener)
    let ready = DispatchSemaphore(value: 0)
    listener.stateUpdateHandler = { state in
      switch state {
      case .ready, .failed, .cancelled: ready.signal()
      default: break
      }
    }
    listener.newConnectionHandler = { [weak self, weak relay] connection in
      guard let self, let relay, relay.accept(connection) else { connection.cancel(); return }
      connection.start(queue: self.queue)
      self.readRequest(on: connection, buffer: Data(), expectedTotal: nil, airPlay: relay.media)
    }

    airPlayLock.lock()
    defer { airPlayLock.unlock() }
    guard port != 0 else { throw URLError(.cancelled) }
    listener.start(queue: queue)
    guard ready.wait(timeout: .now() + 4) == .success, let port = listener.port else {
      relay.stop()
      throw URLError(.cannotConnectToHost)
    }
    airPlay?.stop()
    airPlay = relay
    return (media.id, "http://\(address):\(port.rawValue)\(media.path)")
  }

  private func stopAirPlay(id: String? = nil) {
    airPlayLock.lock()
    defer { airPlayLock.unlock() }
    if id == nil || airPlay?.media.id == id {
      airPlay?.stop()
      airPlay = nil
    }
  }

  private static func lanAddress() -> IPv4Address? {
    var interfaces: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&interfaces) == 0 else { return nil }
    defer { freeifaddrs(interfaces) }
    var current = interfaces
    var fallback: IPv4Address?
    while let info = current {
      current = info.pointee.ifa_next
      let item = info.pointee
      let name = String(cString: item.ifa_name)
      guard name.hasPrefix("en"), (item.ifa_flags & UInt32(IFF_UP)) != 0,
            let socket = item.ifa_addr, Int32(socket.pointee.sa_family) == AF_INET else { continue }
      let bytes = socket.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { pointer in
        withUnsafeBytes(of: pointer.pointee.sin_addr) { Data($0) }
      }
      guard let address = IPv4Address(bytes) else { continue }
      if name == "en0" { return address }
      fallback = fallback ?? address
    }
    return fallback
  }

  private func airPlayMedia(url: String, format: String) throws -> AirPlayMedia {
    let id = UUID().uuidString.lowercased()
    let prefix = "/play/\(id)"
    if format == "mp4", let query = airPlaySegment(url) {
      let path = prefix + "/video.mp4"
      return AirPlayMedia(id: id, path: path, playlists: [:], resources: [path: query])
    }
    guard format == "hls", let source = ownMediaURL(url) else {
      throw URLError(.badURL)
    }
    stateLock.lock()
    let registered = playlists
    stateLock.unlock()

    func registeredPlaylist(_ url: URLComponents) -> String? {
      let localPrefix = "/__lumi/playlist/\(sessionSecret)/"
      guard url.query == nil, url.path.hasPrefix(localPrefix), url.path.hasSuffix(".m3u8") else { return nil }
      return registered[String(url.path.dropFirst(localPrefix.count).dropLast(5))]
    }
    guard let text = registeredPlaylist(source) else { throw URLError(.badServerResponse) }

    var resources: [String: [String: String]] = [:]
    var paths: [String: String] = [:]
    var manifests: [String: Data] = [:]
    var nextPath = 0
    let uri = try NSRegularExpression(pattern: #"([:,]\s*)URI="([^"]+)""#)
    func rewrite(_ manifest: String, depth: Int) throws -> Data {
      guard depth < 4, manifest.hasPrefix("#EXTM3U") else { throw URLError(.badServerResponse) }
      func map(_ reference: String, fallback: String, allowPlaylist: Bool = false) throws -> String {
        if let path = paths[reference] { return path }
        let index = nextPath
        nextPath += 1
        if allowPlaylist, let child = ownMediaURL(reference), let body = registeredPlaylist(child) {
          let path = "\(prefix)/\(index).m3u8"
          let rewritten = try rewrite(body, depth: depth + 1)
          manifests[path] = rewritten
          paths[reference] = path
          return path
        }
        guard let query = airPlaySegment(reference) else { throw URLError(.badURL) }
        let extensions = ["ts", "mp4", "m4s", "m4a", "aac", "ac3", "ec3", "vtt", "webvtt", "key", "bin", "jpg", "png"]
        let original = query["u"].flatMap(Self.decodeBase64Url).flatMap(URL.init(string:))
        let ext = original?.pathExtension.lowercased() ?? ""
        let path = "\(prefix)/\(index).\(extensions.contains(ext) ? ext : fallback)"
        paths[reference] = path
        resources[path] = query
        return path
      }
      let lines = try manifest.components(separatedBy: "\n").map { raw in
        let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if line.isEmpty { return line }
        if !line.hasPrefix("#") { return try map(line, fallback: "ts", allowPlaylist: true) }
        let matches = uri.matches(in: line, range: NSRange(line.startIndex..., in: line))
        let value = NSMutableString(string: line)
        for match in matches.reversed() {
          guard let range = Range(match.range(at: 2), in: line) else { continue }
          let rendition = line.hasPrefix("#EXT-X-MEDIA:")
          let fallback = line.hasPrefix("#EXT-X-KEY:") || line.hasPrefix("#EXT-X-SESSION-KEY:") ? "key" : "mp4"
          value.replaceCharacters(in: match.range(at: 2),
            with: try map(String(line[range]), fallback: rendition ? "m3u8" : fallback, allowPlaylist: rendition))
        }
        return value as String
      }
      return Data(lines.joined(separator: "\n").utf8)
    }
    let path = prefix + "/video.m3u8"
    let body = try rewrite(text, depth: 0)
    manifests[path] = body
    return AirPlayMedia(id: id, path: path, playlists: manifests, resources: resources)
  }

  private func ownMediaURL(_ reference: String) -> URLComponents? {
    guard let url = URLComponents(string: reference), url.scheme == "http", url.host == "127.0.0.1", url.port == Int(port),
          url.user == nil, url.password == nil, url.fragment == nil else { return nil }
    return url
  }

  private func airPlaySegment(_ reference: String) -> [String: String]? {
    guard let url = ownMediaURL(reference), url.path == "/__lumi/seg/\(sessionSecret)" else { return nil }
    var query: [String: String] = [:]
    for item in url.queryItems ?? [] { query[item.name] = item.value }
    guard let encoded = query["u"], let value = Self.decodeBase64Url(encoded), let upstream = URL(string: value),
          upstream.scheme == "http" || upstream.scheme == "https" else { return nil }
    return query
  }

  private func serveAirPlay(_ req: ParsedHTTPRequest, media: AirPlayMedia, on connection: NWConnection) {
    let resource = media.resources[req.path]
    let playlist = media.playlists[req.path]
    guard (playlist != nil || resource != nil), req.queryItems.isEmpty, req.body.isEmpty else {
      sendResponse(connection, status: 404, headers: [:], body: Data())
      return
    }
    if req.method == "OPTIONS" {
      var headers = corsHeaders()
      headers["Access-Control-Allow-Methods"] = "GET, HEAD, OPTIONS"
      sendResponse(connection, status: 204, headers: headers, body: Data())
      return
    }
    guard req.method == "GET" || req.method == "HEAD" else {
      sendResponse(connection, status: 405, headers: [:], body: Data())
      return
    }
    if let playlist {
      var headers = corsHeaders()
      headers["Content-Type"] = "application/vnd.apple.mpegurl"
      headers["Cache-Control"] = "no-store"
      sendResponse(connection, status: 200, headers: headers, body: playlist, headOnly: req.method == "HEAD")
    } else if let query = resource {
      let segment = ParsedHTTPRequest(method: req.method, target: req.target, path: req.path,
        queryItems: query, headers: req.headers, body: Data())
      handleSegmentProxy(segment, on: connection, streaming: true, mediaType: media.playlists.isEmpty ? "video/mp4" : nil)
    } else {
      sendResponse(connection, status: 404, headers: [:], body: Data())
    }
  }

  private func handleSegmentProxy(_ req: ParsedHTTPRequest, on connection: NWConnection, streaming: Bool = false, mediaType: String? = nil) {
    guard let encoded = req.queryItems["u"],
          let rawUrl = Self.decodeBase64Url(encoded),
          let url = URL(string: rawUrl),
          let scheme = url.scheme?.lowercased(),
          scheme == "http" || scheme == "https"
    else {
      sendResponse(connection, status: 400, headers: ["Content-Type": "text/plain"], body: Data("Invalid segment URL".utf8))
      return
    }

    var upstream = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
    upstream.setValue(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      forHTTPHeaderField: "User-Agent"
    )
    if let r = req.queryItems["r"], let ref = Self.decodeBase64Url(r), !ref.isEmpty {
      upstream.setValue(ref, forHTTPHeaderField: "Referer")
    }
    if let rangeHeader = req.headers["range"] {
      upstream.setValue(rangeHeader, forHTTPHeaderField: "Range")
    }
    if let encoded = req.queryItems["h"], let text = Self.decodeBase64Url(encoded),
       let data = text.data(using: .utf8), let headers = (try? JSONSerialization.jsonObject(with: data)) as? [String: String] {
      for (key, value) in headers.sorted(by: { $0.key < $1.key }).prefix(64) where Self.isPlaybackHeader(key, value) {
        upstream.setValue(value, forHTTPHeaderField: key)
      }
      if let rangeHeader = req.headers["range"] { upstream.setValue(rangeHeader, forHTTPHeaderField: "Range") }
    }
    upstream.httpMethod = req.method
    if req.queryItems["public"] == "1" {
      if let encoded = req.queryItems["a"], let agent = Self.decodeBase64Url(encoded),
         (1...1024).contains(agent.utf8.count), agent.utf8.allSatisfy({ (32...126).contains($0) }) {
        upstream.setValue(agent, forHTTPHeaderField: "User-Agent")
      }
      if let encoded = req.queryItems["accept"], let accept = Self.decodeBase64Url(encoded),
         (1...1024).contains(accept.utf8.count), accept.utf8.allSatisfy({ (32...126).contains($0) }) {
        upstream.setValue(accept, forHTTPHeaderField: "Accept")
      }
      streamSegment(upstream, publicOnly: true, mediaType: mediaType, on: connection)
      return
    }
    if streaming || req.headers["range"] != nil || req.queryItems["h"] != nil {
      streamSegment(upstream, publicOnly: false, mediaType: mediaType, on: connection)
      return
    }

    redirectSession.dataTask(with: upstream) { [weak self] data, response, error in
      guard let self else {
        connection.cancel()
        return
      }
      guard error == nil, let httpResp = response as? HTTPURLResponse, let data else {
        self.sendResponse(connection, status: 502, headers: self.corsHeaders(), body: Data("Upstream segment error".utf8))
        return
      }
      var headers = self.corsHeaders()
      headers["Content-Type"] = httpResp.value(forHTTPHeaderField: "Content-Type") ?? "video/mp2t"
      headers["Accept-Ranges"] = "bytes"
      if let cr = httpResp.value(forHTTPHeaderField: "Content-Range") {
        headers["Content-Range"] = cr
      }
      headers["Cache-Control"] = "no-store"
      self.sendResponse(connection, status: httpResp.statusCode, headers: headers, body: data)
    }.resume()
  }

  static func isPlaybackHeader(_ key: String, _ value: String) -> Bool {
    let name = key.lowercased()
    let limit = name == "cookie" || name == "authorization" ? 16384 : 1024
    return name.range(of: "^[!#$%&'*+.^_`|~a-z0-9-]+$", options: .regularExpression) != nil &&
      name.range(of: "^(host$|connection$|content-length$|transfer-encoding$|proxy-|x-lumi-|x-forwarded-|x-real-ip$|forwarded$|keep-alive$|te$|trailer$|upgrade$)", options: .regularExpression) == nil &&
      (1...limit).contains(value.utf8.count) && value.utf8.allSatisfy { (32...126).contains($0) }
  }

  private func streamSegment(_ request: URLRequest, publicOnly: Bool, mediaType: String?, on connection: NWConnection) {
    Task {
      var started = false
      do {
        let bytes: URLSession.AsyncBytes
        let response: HTTPURLResponse
        if publicOnly {
          (bytes, response) = try await publicResponse(request, session: publicMediaSession, followRedirects: true)
        } else {
          let (stream, rawResponse) = try await airPlayMediaSession.bytes(for: request)
          guard let http = rawResponse as? HTTPURLResponse else {
            stream.task.cancel()
            throw URLError(.badServerResponse)
          }
          (bytes, response) = (stream, http)
        }
        defer { bytes.task.cancel() }
        let type = response.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream"
        guard !publicOnly || (!type.lowercased().contains("mpegurl") && !(300...399).contains(response.statusCode)) else {
          throw URLError(.badServerResponse)
        }
        var headers = corsHeaders()
        headers["Content-Type"] = mediaType ?? type
        headers["Content-Range"] = response.value(forHTTPHeaderField: "Content-Range")
        headers["Accept-Ranges"] = response.value(forHTTPHeaderField: "Accept-Ranges")
        headers["Cache-Control"] = "no-store"
        let length = request.httpMethod == "HEAD"
          ? response.value(forHTTPHeaderField: "Content-Length").flatMap(Int64.init) ?? -1
          : response.expectedContentLength
        let identity = response.value(forHTTPHeaderField: "Content-Encoding") == nil
        let range = response.statusCode == 200 && identity
          ? Self.boundedRange(request.value(forHTTPHeaderField: "Range"), total: length) : nil
        var skip = range?.lowerBound ?? 0
        var remaining = range.map { $0.upperBound - $0.lowerBound + 1 } ?? -1
        if let range {
          let total = length >= 0 ? String(length) : "*"
          headers["Content-Range"] = "bytes \(range.lowerBound)-\(range.upperBound)/\(total)"
          headers["Content-Length"] = String(remaining)
        } else if length >= 0 && identity {
          headers["Content-Length"] = String(length)
        }
        started = true
        try await sendChunk(Self.responseHeader(status: range == nil ? response.statusCode : 206, headers: headers), on: connection)
        if request.httpMethod == "HEAD" {
          connection.cancel()
          return
        }
        var chunk = Data()
        chunk.reserveCapacity(65536)
        for try await byte in bytes {
          if skip > 0 { skip -= 1; continue }
          chunk.append(byte)
          if remaining > 0 {
            remaining -= 1
            if remaining == 0 { break }
          }
          if chunk.count >= 65536 {
            try await sendChunk(chunk, on: connection)
            chunk.removeAll(keepingCapacity: true)
          }
        }
        if !chunk.isEmpty { try await sendChunk(chunk, on: connection) }
        connection.cancel()
      } catch {
        if started { connection.cancel() }
        else { sendResponse(connection, status: 502, headers: corsHeaders(), body: Data("Upstream segment error".utf8)) }
      }
    }
  }

  private func sendChunk(_ data: Data, on connection: NWConnection) async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      connection.send(content: data, completion: .contentProcessed { error in
        if let error {
          continuation.resume(throwing: error)
        } else {
          continuation.resume()
        }
      })
    }
  }

  // MARK: - 红果实验文件

  private func hongguoDirectory() -> URL {
    storageRoot.appendingPathComponent("hongguo", isDirectory: true)
  }

  private func isHongguoKey(_ key: String) -> Bool {
    guard key.count >= 16, key.count <= 64 else { return false }
    return key.unicodeScalars.allSatisfy { scalar in
      (scalar >= "0" && scalar <= "9") || (scalar >= "a" && scalar <= "f")
    }
  }

  /// 红果实验：解密后的 MP4 由 JS 分块 POST 上来（单个本地请求最多 8MB，一集可能更大），
  /// 存在应用私有目录，再用带 Range 的本地地址交给 <video>。
  private func handleHongguoFile(_ req: ParsedHTTPRequest, on connection: NWConnection) {
    let rest = String(req.path.dropFirst("/__lumi/hongguo/".count))
    let dir = hongguoDirectory()
    if rest.hasPrefix("upload/") {
      guard isAuthorizedHeader(req) else {
        sendResponse(connection, status: 401, headers: ["Content-Type": "text/plain"], body: Data("Unauthorized".utf8))
        return
      }
      guard req.method == "POST" || req.method == "PUT" else {
        sendResponse(connection, status: 405, headers: [:], body: Data())
        return
      }
      let key = String(rest.dropFirst("upload/".count))
      guard isHongguoKey(key) else {
        sendResponse(connection, status: 400, headers: ["Content-Type": "text/plain"], body: Data("Invalid key".utf8))
        return
      }
      let offset = Int64(req.queryItems["offset"] ?? "") ?? -1
      let total = Int64(req.queryItems["total"] ?? "") ?? -1
      guard offset >= 0, total > 0, offset + Int64(req.body.count) <= total else {
        sendResponse(connection, status: 400, headers: ["Content-Type": "text/plain"], body: Data("Bad range".utf8))
        return
      }
      do {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let part = dir.appendingPathComponent("\(key).part")
        if offset == 0 || !FileManager.default.fileExists(atPath: part.path) {
          FileManager.default.createFile(atPath: part.path, contents: nil)
          let reset = try FileHandle(forWritingTo: part)
          try reset.truncate(atOffset: 0)
          try reset.close()
        }
        let handle = try FileHandle(forWritingTo: part)
        defer { try? handle.close() }
        try handle.seek(toOffset: UInt64(offset))
        try handle.write(contentsOf: req.body)
        try handle.synchronize()
        let done = offset + Int64(req.body.count) == total
        if done {
          let target = dir.appendingPathComponent("\(key).mp4")
          try? FileManager.default.removeItem(at: target)
          try FileManager.default.moveItem(at: part, to: target)
          pruneHongguoCache(dir: dir, keep: key)
        }
        let body = Data((done ? "{\"done\":true}" : "{\"done\":false}").utf8)
        sendResponse(connection, status: 200, headers: ["Content-Type": "application/json"], body: body)
      } catch {
        sendResponse(connection, status: 500, headers: ["Content-Type": "text/plain"], body: Data(error.localizedDescription.utf8))
      }
      return
    }
    guard let slash = rest.firstIndex(of: "/") else {
      sendResponse(connection, status: 404, headers: [:], body: Data())
      return
    }
    let token = String(rest[..<slash])
    guard token == sessionSecret else {
      sendResponse(connection, status: 401, headers: ["Content-Type": "text/plain"], body: Data("Unauthorized".utf8))
      return
    }
    let file = String(rest[rest.index(after: slash)...])
    guard file.hasSuffix(".mp4") else {
      sendResponse(connection, status: 404, headers: [:], body: Data())
      return
    }
    let key = String(file.dropLast(4))
    guard isHongguoKey(key) else {
      sendResponse(connection, status: 404, headers: [:], body: Data())
      return
    }
    let target = dir.appendingPathComponent("\(key).mp4")
    guard let attrs = try? FileManager.default.attributesOfItem(atPath: target.path),
          let size = (attrs[.size] as? NSNumber)?.int64Value else {
      sendResponse(connection, status: 404, headers: [:], body: Data())
      return
    }
    let total = size
    let range = hongguoByteRange(req.headers["range"], total: total)
    let start = range?.lowerBound ?? 0
    let length = range.map { $0.upperBound - $0.lowerBound + 1 } ?? total
    var headers = corsHeaders()
    headers["Content-Type"] = "video/mp4"
    headers["Accept-Ranges"] = "bytes"
    headers["Cache-Control"] = "no-store"
    if let range { headers["Content-Range"] = "bytes \(range.lowerBound)-\(range.upperBound)/\(total)" }
    headers["Content-Length"] = String(length)
    let status = range == nil ? 200 : 206
    if req.method == "HEAD" {
      Task {
        try? await sendChunk(Self.responseHeader(status: status, headers: headers), on: connection)
        connection.cancel()
      }
      return
    }
    Task {
      do {
        try await sendChunk(Self.responseHeader(status: status, headers: headers), on: connection)
        let handle = try FileHandle(forReadingFrom: target)
        defer { try? handle.close() }
        try handle.seek(toOffset: UInt64(start))
        var remaining = length
        while remaining > 0 {
          let want = Int(min(65536, remaining))
          guard let chunk = try handle.read(upToCount: want), !chunk.isEmpty else { break }
          try await sendChunk(chunk, on: connection)
          remaining -= Int64(chunk.count)
        }
        connection.cancel()
      } catch {
        connection.cancel()
      }
    }
  }

  /// bytes=start-end / bytes=start- / bytes=-suffix；多段 Range 当整份文件处理。
  private func hongguoByteRange(_ header: String?, total: Int64) -> ClosedRange<Int64>? {
    guard let header, header.hasPrefix("bytes="), total > 0 else { return nil }
    let spec = String(header.dropFirst(6)).trimmingCharacters(in: .whitespaces)
    guard !spec.contains(",") else { return nil }
    let parts = spec.split(separator: "-", omittingEmptySubsequences: false)
    guard parts.count == 2 else { return nil }
    if parts[0].isEmpty {
      guard let suffix = Int64(parts[1]), suffix > 0 else { return nil }
      return max(0, total - suffix)...(total - 1)
    }
    guard let start = Int64(parts[0]), start >= 0, start < total else { return nil }
    if parts[1].isEmpty { return start...(total - 1) }
    guard let end = Int64(parts[1]), end >= start else { return nil }
    return start...min(end, total - 1)
  }

  private func pruneHongguoCache(dir: URL, keep: String) {
    do {
      let cutoff = Date().addingTimeInterval(-7 * 24 * 3600)
      let files = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey, .fileSizeKey])
      var kept: [(URL, Int64, Date)] = []
      for file in files {
        let name = file.lastPathComponent
        guard name.hasSuffix(".mp4") || name.hasSuffix(".part"), name != "\(keep).mp4" else { continue }
        let values = try file.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
        let date = values.contentModificationDate ?? .distantPast
        let size = Int64(values.fileSize ?? 0)
        if date < cutoff { try? FileManager.default.removeItem(at: file) } else { kept.append((file, size, date)) }
      }
      kept.sort { $0.2 < $1.2 }
      var total = kept.reduce(Int64(0)) { $0 + $1.1 }
      for item in kept {
        if total <= 1_610_612_736 { break }
        total -= item.1
        try? FileManager.default.removeItem(at: item.0)
      }
    } catch {}
  }

  private func handleStorage(_ req: ParsedHTTPRequest, on connection: NWConnection) {
    let rawKey = String(req.path.dropFirst("/__lumi/storage/".count))
    let decodedKey = rawKey.removingPercentEncoding ?? rawKey
    guard Self.isValidStorageKey(decodedKey) else {
      sendResponse(connection, status: 400, headers: ["Content-Type": "text/plain"], body: Data("Invalid key".utf8))
      return
    }
    let fileURL = storageRoot.appendingPathComponent("\(decodedKey).json")

    if req.method == "GET" {
      do {
        let data = try Data(contentsOf: fileURL)
        sendResponse(connection, status: 200, headers: [
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        ], body: data)
      } catch let error as NSError {
        let missing = error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError
        sendResponse(connection, status: missing ? 404 : 500, headers: ["Content-Type": "text/plain"], body: Data())
      }
      return
    }

    if req.method == "PUT" {
      do {
        try FileManager.default.createDirectory(at: storageRoot, withIntermediateDirectories: true)
        try req.body.write(to: fileURL, options: .atomic)
        sendResponse(connection, status: 204, headers: [:], body: Data())
      } catch {
        sendResponse(connection, status: 500, headers: ["Content-Type": "text/plain"], body: Data(error.localizedDescription.utf8))
      }
      return
    }

    sendResponse(connection, status: 405, headers: ["Content-Type": "text/plain"], body: Data("Method Not Allowed".utf8))
  }

  private func handleNativeAction(_ req: ParsedHTTPRequest, on connection: NWConnection) {
    let actionName = String(req.path.dropFirst("/__lumi/native/".count))
    let payload = ((try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any]) ?? [:]
    let event = NativeActionEvent(name: actionName, payload: payload)
    DispatchQueue.main.async { [weak self] in
      self?.onNativeAction?(event)
    }
    sendResponse(connection, status: 204, headers: [:], body: Data())
  }

  private func handleStatic(_ req: ParsedHTTPRequest, on connection: NWConnection) {
    var relPath = req.path
    if relPath == "/" || relPath.isEmpty {
      relPath = "/index.html"
    }
    let cleaned = relPath.removingPercentEncoding ?? relPath
    if cleaned.contains("..") {
      sendResponse(connection, status: 403, headers: ["Content-Type": "text/plain"], body: Data("Forbidden".utf8))
      return
    }
    let trimmed = cleaned.hasPrefix("/") ? String(cleaned.dropFirst()) : cleaned
    let candidate = webRoot.appendingPathComponent(trimmed).standardizedFileURL
    let rootPath = webRoot.path.hasSuffix("/") ? webRoot.path : webRoot.path + "/"
    guard candidate.path.hasPrefix(rootPath),
          let data = try? Data(contentsOf: candidate)
    else {
      sendResponse(connection, status: 404, headers: ["Content-Type": "text/plain"], body: Data("Not Found".utf8))
      return
    }
    let mime = Self.mimeType(for: candidate.pathExtension.lowercased())
    let cache = trimmed.hasPrefix("assets/") ? "public, max-age=31536000, immutable" : "no-cache"
    let headers: [String: String] = [
      "Content-Type": mime,
      "Cache-Control": cache,
    ]
    sendResponse(connection, status: 200, headers: headers, body: req.method == "HEAD" ? Data() : data)
  }

  // MARK: - HTTP Response Writer

  private func corsHeaders() -> [String: String] {
    [
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Lumi-Token, Range",
    ]
  }

  private static func responseHeader(status: Int, headers: [String: String]) -> Data {
    var response = "HTTP/1.1 \(status) \(Self.reasonPhrase(for: status))\r\n"
    for (k, v) in headers {
      let safeValue = v.replacingOccurrences(of: "\r", with: "").replacingOccurrences(of: "\n", with: "")
      response += "\(k): \(safeValue)\r\n"
    }
    return Data((response + "Connection: close\r\n\r\n").utf8)
  }

  private func sendResponse(_ connection: NWConnection, status: Int, headers: [String: String], body: Data, headOnly: Bool = false) {
    var headers = headers
    if status != 204 { headers["Content-Length"] = String(body.count) }
    var packet = Self.responseHeader(status: status, headers: headers)
    if status != 204 && !headOnly {
      packet.append(body)
    }

    connection.send(content: packet, completion: .contentProcessed { _ in
      connection.cancel()
    })
  }

  // MARK: - Utilities

  static func isPublicRouteURL(_ url: URL) -> Bool {
    guard PublicRouteProxy.isAllowedURL(url), let host = url.host else { return false }
    return (try? PublicRouteProxy.resolveHost(host)) != nil
  }

  static func generateSecret() -> String {
    var bytes = [UInt8](repeating: 0, count: 24)
    _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    return bytes.map { String(format: "%02x", $0) }.joined()
  }

  static func decodeBase64Url(_ input: String) -> String? {
    var base64 = input.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    let rem = base64.count % 4
    if rem != 0 {
      base64 += String(repeating: "=", count: 4 - rem)
    }
    guard let data = Data(base64Encoded: base64) else { return nil }
    return String(data: data, encoding: .utf8)
  }

  static func boundedRange(_ header: String?, total: Int64) -> ClosedRange<Int64>? {
    guard let header, header.hasPrefix("bytes=") else { return nil }
    let parts = header.dropFirst(6).split(separator: "-", omittingEmptySubsequences: false)
    guard parts.count == 2, let start = Int64(parts[0]), let end = Int64(parts[1]),
          start >= 0, end >= start, end - start < Int64.max, total < 0 || end < total else { return nil }
    return start...end
  }

  static func isValidStorageKey(_ key: String) -> Bool {
    guard !key.isEmpty, key.count <= 64, key != ".", !key.contains("..") else { return false }
    return key.unicodeScalars.allSatisfy { scalar in
      (scalar >= "a" && scalar <= "z")
        || (scalar >= "A" && scalar <= "Z")
        || (scalar >= "0" && scalar <= "9")
        || scalar == "-" || scalar == "_" || scalar == "."
    }
  }

  static func decompressBrotli(_ input: Data) -> Data? {
    if input.isEmpty { return Data() }
    let chunkSize = 65536
    let dstBuffer = UnsafeMutablePointer<UInt8>.allocate(capacity: chunkSize)
    defer { dstBuffer.deallocate() }

    var output = Data()
    return input.withUnsafeBytes { rawBuf -> Data? in
      guard let srcBase = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return nil }
      var stream = compression_stream(
        dst_ptr: dstBuffer,
        dst_size: chunkSize,
        src_ptr: srcBase,
        src_size: input.count,
        state: nil
      )
      guard compression_stream_init(&stream, COMPRESSION_STREAM_DECODE, COMPRESSION_BROTLI) != COMPRESSION_STATUS_ERROR else {
        return nil
      }
      defer { compression_stream_destroy(&stream) }
      stream.src_ptr = srcBase
      stream.src_size = input.count

      while true {
        stream.dst_ptr = dstBuffer
        stream.dst_size = chunkSize
        let status = compression_stream_process(&stream, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
        let produced = chunkSize - stream.dst_size
        if produced > 0 {
          output.append(dstBuffer, count: produced)
        }
        switch status {
        case COMPRESSION_STATUS_OK:
          if produced == 0 && stream.src_size == 0 {
            return output
          }
        case COMPRESSION_STATUS_END:
          return output
        default:
          return nil
        }
      }
    }
  }

  static func mimeType(for ext: String) -> String {
    switch ext {
    case "html": return "text/html; charset=utf-8"
    case "js", "mjs": return "application/javascript; charset=utf-8"
    case "css": return "text/css; charset=utf-8"
    case "json": return "application/json; charset=utf-8"
    case "svg": return "image/svg+xml"
    case "png": return "image/png"
    case "jpg", "jpeg": return "image/jpeg"
    case "webp": return "image/webp"
    case "woff2": return "font/woff2"
    case "tsv": return "text/tab-separated-values; charset=utf-8"
    case "m3u8": return "application/vnd.apple.mpegurl; charset=utf-8"
    default: return "application/octet-stream"
    }
  }

  static func reasonPhrase(for status: Int) -> String {
    switch status {
    case 200: return "OK"
    case 204: return "No Content"
    case 206: return "Partial Content"
    case 400: return "Bad Request"
    case 401: return "Unauthorized"
    case 403: return "Forbidden"
    case 404: return "Not Found"
    case 405: return "Method Not Allowed"
    case 413: return "Payload Too Large"
    case 500: return "Internal Server Error"
    case 502: return "Bad Gateway"
    default: return "OK"
    }
  }
}
