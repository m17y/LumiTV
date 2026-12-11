import Darwin
import Foundation
import Network

// URLSession keeps the original hostname for TLS. Its HTTP/CONNECT proxy connects
// only to the literal addresses from the DNS answer that passed the public policy.
final class PublicRouteProxy {
  typealias Resolver = (String) throws -> [NWEndpoint.Host]
  typealias Connector = (NWEndpoint.Host, NWEndpoint.Port) -> NWConnection

  private let password = LocalProxyServer.generateSecret()
  private let resolver: Resolver
  private let connector: Connector
  private let queue = DispatchQueue(label: "com.liuying.ios.public-proxy", qos: .userInitiated)
  private let lock = NSLock()
  private var listener: NWListener?
  private var relays: [ObjectIdentifier: PublicRouteRelay] = [:]
  private var closed = true
  private(set) var port: UInt16 = 0

  init(
    resolver: @escaping Resolver = PublicRouteProxy.resolveHost,
    connector: @escaping Connector = { NWConnection(host: $0, port: $1, using: .tcp) }
  ) {
    self.resolver = resolver
    self.connector = connector
  }

  deinit { stop() }

  func start() throws {
    if listener != nil, port != 0 { return }
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
    let listener = try NWListener(using: parameters)
    let ready = DispatchSemaphore(value: 0)
    var startError: Error?
    listener.stateUpdateHandler = { [weak self] state in
      switch state {
      case .ready:
        self?.port = listener.port?.rawValue ?? 0
        ready.signal()
      case .failed(let error):
        startError = error
        ready.signal()
      default: break
      }
    }
    listener.newConnectionHandler = { [weak self] connection in
      guard let self else { connection.cancel(); return }
      self.accept(connection)
    }
    lock.lock()
    closed = false
    self.listener = listener
    lock.unlock()
    listener.start(queue: queue)
    guard ready.wait(timeout: .now() + 5) == .success, startError == nil, port != 0 else {
      stop()
      throw startError ?? URLError(.cannotConnectToHost)
    }
  }

  func stop() {
    lock.lock()
    closed = true
    let listener = self.listener
    self.listener = nil
    port = 0
    let remaining = Array(relays.values)
    relays.removeAll()
    lock.unlock()
    listener?.stateUpdateHandler = nil
    listener?.cancel()
    remaining.forEach { $0.cancel() }
  }

  func makeSession(resourceTimeout: TimeInterval) -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.httpCookieAcceptPolicy = .never
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.connectionProxyDictionary = [
      "HTTPEnable": 1, "HTTPProxy": "127.0.0.1", "HTTPPort": Int(port),
      "HTTPSEnable": 1, "HTTPSProxy": "127.0.0.1", "HTTPSPort": Int(port),
      "ProxyAutoConfigEnable": 0, "ProxyAutoDiscoveryEnable": 0,
      "ExceptionsList": [String](), "ExcludeSimpleHostnames": 0,
    ]
    config.timeoutIntervalForResource = resourceTimeout
    config.httpAdditionalHeaders = ["Accept-Encoding": "identity"]
    return URLSession(configuration: config)
  }

  func response(
    _ request: URLRequest, session: URLSession, followRedirects: Bool
  ) async throws -> (URLSession.AsyncBytes, HTTPURLResponse) {
    guard let url = request.url, Self.isAllowedURL(url) else { throw URLError(.badURL) }
    let delegate = PublicRouteTaskDelegate(password: password, port: port, followRedirects: followRedirects)
    let (bytes, response) = try await session.bytes(for: request, delegate: delegate)
    guard let response = response as? HTTPURLResponse else {
      bytes.task.cancel()
      throw URLError(.badServerResponse)
    }
    return (bytes, response)
  }

  private func accept(_ connection: NWConnection) {
    let key = ObjectIdentifier(connection)
    let relay = PublicRouteRelay(connection: connection, password: password, resolver: resolver, connector: connector) { [weak self] in
      guard let self else { return }
      self.lock.lock()
      self.relays[key] = nil
      self.lock.unlock()
    }
    lock.lock()
    guard !closed, relays.count < 64 else { lock.unlock(); connection.cancel(); return }
    relays[key] = relay
    lock.unlock()
    relay.start()
  }

  static func isAllowedURL(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
          let host = url.host, url.user == nil, url.password == nil,
          url.fragment == nil, url.absoluteString.utf8.count <= 4096,
          url.port == nil || (1...65535).contains(url.port!) else { return false }
    return allowedHost(host)
  }

  private static func allowedHost(_ raw: String) -> Bool {
    let host = raw.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]."))
    let local = ["localhost", "local", "internal", "home", "lan", "test", "invalid", "onion"]
    guard !host.isEmpty, !host.contains("%"), (host.contains(".") || host.contains(":")),
          !local.contains(where: { host == $0 || host.hasSuffix("." + $0) }) else { return false }
    if let address = IPv4Address(host) { return isPublic(.ipv4(address)) }
    if let address = IPv6Address(host) { return isPublic(.ipv6(address)) }
    return !host.contains(":") && host.utf8.allSatisfy {
      (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 46
    }
  }

  static func validatedAddresses(_ addresses: [NWEndpoint.Host], allowFakeIp: Bool = false) throws -> [NWEndpoint.Host] {
    guard !addresses.isEmpty, addresses.allSatisfy({ isPublic($0, allowFakeIp: allowFakeIp) }) else { throw URLError(.badURL) }
    var seen = Set<NWEndpoint.Host>()
    return addresses.filter { seen.insert($0).inserted }
  }

  static func resolveHost(_ rawHost: String) throws -> [NWEndpoint.Host] {
    let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]."))
    let allowFakeIp = IPv4Address(host) == nil && IPv6Address(host) == nil
    var hints = addrinfo()
    hints.ai_family = AF_UNSPEC
    hints.ai_socktype = SOCK_STREAM
    var result: UnsafeMutablePointer<addrinfo>?
    guard getaddrinfo(host, nil, &hints, &result) == 0, let first = result else { throw URLError(.dnsLookupFailed) }
    defer { freeaddrinfo(first) }
    var addresses: [NWEndpoint.Host] = []
    var current: UnsafeMutablePointer<addrinfo>? = first
    while let record = current {
      guard let socket = record.pointee.ai_addr else { throw URLError(.badURL) }
      switch Int32(socket.pointee.sa_family) {
      case AF_INET:
        var value = UnsafeRawPointer(socket).assumingMemoryBound(to: sockaddr_in.self).pointee.sin_addr
        let data = withUnsafeBytes(of: &value) { Data($0) }
        guard let address = IPv4Address(data) else { throw URLError(.badURL) }
        addresses.append(.ipv4(address))
      case AF_INET6:
        var value = UnsafeRawPointer(socket).assumingMemoryBound(to: sockaddr_in6.self).pointee.sin6_addr
        let data = withUnsafeBytes(of: &value) { Data($0) }
        guard let address = IPv6Address(data) else { throw URLError(.badURL) }
        addresses.append(.ipv6(address))
      default: throw URLError(.badURL)
      }
      current = record.pointee.ai_next
    }
    // IPv6 first only when the startup probe proved IPv6 leaves the device; otherwise a
    // blackholed answer costs two seconds per address before IPv4 is ever tried.
    return orderedAddresses(try validatedAddresses(addresses, allowFakeIp: allowFakeIp),
                            preferIPv6: AddressFamily.prefersIPv6())
  }

  private static func isPublic(_ host: NWEndpoint.Host, allowFakeIp: Bool = false) -> Bool {
    switch host {
    case .ipv4(let address): return publicIPv4(Array(address.rawValue), allowFakeIp: allowFakeIp)
    case .ipv6(let address):
      let bytes = Array(address.rawValue)
      let isV4Mapped = bytes.prefix(10).allSatisfy({ $0 == 0 }) && bytes[10] == 255 && bytes[11] == 255
      let isNat64 = bytes[0] == 0x00 && bytes[1] == 0x64 && bytes[2] == 0xff && bytes[3] == 0x9b && bytes[4..<12].allSatisfy({ $0 == 0 })
      if isV4Mapped || isNat64 {
        return publicIPv4(Array(bytes[12..<16]), allowFakeIp: allowFakeIp)
      }
      return (0x20...0x3f).contains(bytes[0]) && !(bytes[0] == 0x20 && bytes[1] == 2) &&
        !(bytes[0] == 0x20 && bytes[1] == 1 && ((bytes[2] == 0x0d && bytes[3] == 0xb8) || (bytes[2] == 0 && bytes[3] == 0)))
    default: return false // An unresolved hostname must never reach the connector.
    }
  }

  private static func publicIPv4(_ bytes: [UInt8], allowFakeIp: Bool = false) -> Bool {
    let a = bytes[0], b = bytes[1]
    return (1...223).contains(a) && a != 10 && a != 127 && !(a == 100 && (64...127).contains(b)) &&
      !(a == 169 && b == 254) && !(a == 172 && (16...31).contains(b)) &&
      !(a == 192 && b == 168) && (allowFakeIp || !(a == 198 && (18...19).contains(b)))
  }
}

private final class PublicRouteTaskDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  private let password: String
  private let port: UInt16
  private let followRedirects: Bool
  private var remaining = 5

  init(password: String, port: UInt16, followRedirects: Bool) {
    self.password = password
    self.port = port
    self.followRedirects = followRedirects
  }

  func urlSession(
    _ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    let space = challenge.protectionSpace
    guard space.isProxy(), space.host == "127.0.0.1", space.port == Int(port),
          space.authenticationMethod == NSURLAuthenticationMethodHTTPBasic else {
      completionHandler(.performDefaultHandling, nil)
      return
    }
    guard challenge.previousFailureCount == 0 else { completionHandler(.cancelAuthenticationChallenge, nil); return }
    completionHandler(.useCredential, URLCredential(user: "lumi", password: password, persistence: .forSession))
  }

  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    guard followRedirects, remaining > 0, let url = request.url, PublicRouteProxy.isAllowedURL(url) else {
      completionHandler(nil)
      return
    }
    remaining -= 1
    completionHandler(request)
  }
}

private final class PublicRouteRelay {
  private let client: NWConnection
  private let authorization: String
  private let resolver: PublicRouteProxy.Resolver
  private let connector: PublicRouteProxy.Connector
  private let onFinish: () -> Void
  private let queue = DispatchQueue(label: "com.liuying.ios.public-relay", qos: .userInitiated)
  private var upstream: NWConnection?
  private var finished = false
  private var connected = false
  private var addresses: [NWEndpoint.Host] = []
  private var destinationPort = NWEndpoint.Port(rawValue: 443)!
  private var initial = Data()
  private var tunnel = false

  init(
    connection: NWConnection, password: String, resolver: @escaping PublicRouteProxy.Resolver,
    connector: @escaping PublicRouteProxy.Connector, onFinish: @escaping () -> Void
  ) {
    client = connection
    authorization = "Basic " + Data("lumi:\(password)".utf8).base64EncodedString()
    self.resolver = resolver
    self.connector = connector
    self.onFinish = onFinish
  }

  func start() {
    client.stateUpdateHandler = { [weak self] state in
      switch state {
      case .failed, .cancelled: self?.finish()
      default: break
      }
    }
    client.start(queue: queue)
    queue.asyncAfter(deadline: .now() + 10) { [weak self] in
      if let self, !self.connected { self.finish() }
    }
    readHeader(Data())
  }

  func cancel() { queue.async { self.finish() } }

  private func finish() {
    guard !finished else { return }
    finished = true
    client.stateUpdateHandler = nil
    upstream?.stateUpdateHandler = nil
    client.cancel()
    upstream?.cancel()
    onFinish()
  }

  private func reject(_ status: Int) {
    let challenge = status == 407 ? "Proxy-Authenticate: Basic realm=\"Lumi public routes\"\r\n" : ""
    let response = "HTTP/1.1 \(status) Proxy request rejected\r\n\(challenge)Content-Length: 0\r\nConnection: close\r\n\r\n"
    client.send(content: Data(response.utf8), completion: .contentProcessed { [weak self] _ in self?.finish() })
  }

  private func readHeader(_ buffer: Data) {
    client.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, complete, error in
      guard let self, !self.finished else { return }
      guard error == nil else { self.finish(); return }
      var buffer = buffer
      if let data { buffer.append(data) }
      if let separator = buffer.range(of: Data("\r\n\r\n".utf8)) {
        guard separator.upperBound <= 16384, let text = String(data: buffer[..<separator.lowerBound], encoding: .utf8) else {
          self.reject(400); return
        }
        self.open(text, remainder: Data(buffer[separator.upperBound...]))
      } else if buffer.count >= 16384 || complete {
        self.reject(400)
      } else { self.readHeader(buffer) }
    }
  }

  private func open(_ header: String, remainder: Data) {
    let lines = header.components(separatedBy: "\r\n")
    let parts = (lines.first ?? "").split(separator: " ")
    guard parts.count == 3, ["HTTP/1.0", "HTTP/1.1"].contains(String(parts[2])) else { reject(400); return }
    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { reject(400); return }
      let name = line[..<colon].lowercased()
      let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      guard !name.isEmpty, name.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 }),
            !value.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }), headers[name] == nil else { reject(400); return }
      headers[name] = value
    }
    guard headers["proxy-authorization"] == authorization else { reject(407); return }
    guard headers["transfer-encoding"] == nil, headers["content-length"] == nil || headers["content-length"] == "0" else { reject(400); return }
    let method = String(parts[0])
    tunnel = method == "CONNECT"
    guard tunnel || method == "GET" || method == "HEAD" else { reject(405); return }
    let target = String(parts[1])
    guard let components = URLComponents(string: tunnel ? "https://" + target : target),
          let url = components.url, PublicRouteProxy.isAllowedURL(url), let host = components.host,
          (tunnel ? (components.port != nil && components.percentEncodedPath.isEmpty && components.query == nil) : components.scheme == "http"),
          let port = NWEndpoint.Port(rawValue: UInt16(components.port ?? (tunnel ? 443 : 80))) else { reject(403); return }
    destinationPort = port
    if tunnel { initial = remainder }
    else {
      guard remainder.isEmpty else { reject(400); return }
      let path = components.percentEncodedPath.isEmpty ? "/" : components.percentEncodedPath
      let query = components.percentEncodedQuery.map { "?" + $0 } ?? ""
      let hostName = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
      let authority = hostName + (components.port.map { ":\($0)" } ?? "")
      var request = "\(method) \(path)\(query) HTTP/1.1\r\nHost: \(authority)\r\nConnection: close\r\n"
      var excluded: Set<String> = ["host", "connection", "proxy-connection", "proxy-authorization", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", "content-length"]
      for name in (headers["connection"] ?? "").split(separator: ",") {
        excluded.insert(name.trimmingCharacters(in: .whitespaces).lowercased())
      }
      for (name, value) in headers where !excluded.contains(name) { request += "\(name): \(value)\r\n" }
      initial = Data((request + "\r\n").utf8)
    }
    let resolver = self.resolver
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let result = Result { try PublicRouteProxy.validatedAddresses(resolver(host)) }
      self?.queue.async { [weak self] in
        guard let self, !self.finished else { return }
        switch result {
        case .success(let addresses): self.addresses = addresses; self.connectNext()
        case .failure: self.reject(403)
        }
      }
    }
  }

  private func connectNext() {
    guard !finished else { return }
    upstream?.stateUpdateHandler = nil
    upstream?.cancel()
    guard !addresses.isEmpty else { reject(502); return }
    let connection = connector(addresses.removeFirst(), destinationPort)
    upstream = connection
    connection.stateUpdateHandler = { [weak self, weak connection] state in
      guard let self, let connection, !self.finished, self.upstream === connection else { return }
      switch state {
      case .ready:
        self.connected = true
        self.begin(connection)
      case .failed:
        if self.connected { self.finish() } else { self.connectNext() }
      default: break
      }
    }
    connection.start(queue: queue)
    queue.asyncAfter(deadline: .now() + 2) { [weak self, weak connection] in
      guard let self, let connection, !self.finished, !self.connected, self.upstream === connection else { return }
      self.connectNext()
    }
  }

  private func begin(_ connection: NWConnection) {
    if tunnel {
      client.send(content: Data("HTTP/1.1 200 Connection Established\r\n\r\n".utf8), completion: .contentProcessed { [weak self] error in
        guard let self, !self.finished else { return }
        if error != nil { self.finish() } else { self.sendInitial(connection) }
      })
    } else { sendInitial(connection) }
  }

  private func sendInitial(_ connection: NWConnection) {
    connection.send(content: initial, completion: .contentProcessed { [weak self] error in
      guard let self, !self.finished else { return }
      if error != nil { self.finish(); return }
      self.pipe(self.client, to: connection)
      self.pipe(connection, to: self.client)
    })
    initial = Data()
  }

  private func pipe(_ source: NWConnection, to destination: NWConnection) {
    source.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, complete, error in
      guard let self, !self.finished else { return }
      guard error == nil else { self.finish(); return }
      destination.send(content: data, contentContext: complete ? .finalMessage : .defaultMessage, isComplete: true,
        completion: .contentProcessed { [weak self] error in
          guard let self, !self.finished else { return }
          if error != nil || (complete && source === self.upstream) { self.finish() }
          else if !complete { self.pipe(source, to: destination) }
        })
    }
  }
}
