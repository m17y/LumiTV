import Darwin
import Foundation
import Network

/// Whether IPv6 is worth trying before IPv4 on this network.
///
/// RFC 6724 puts IPv6 first, and on a working network that is right. On Chinese cellular it is
/// often wrong in a way the resolver cannot see: the carrier blackholes the IPv6 range of these
/// sources (mostly Cloudflare's `2606:4700::/32`), so packets vanish instead of being refused and
/// every IPv6 attempt burns the whole connect timeout. This proxy abandons an address after two
/// seconds, so two or three blackholed answers spend the entire six-and-a-half second request
/// budget before IPv4 is ever tried.
///
/// So the guess is measured instead of assumed: once per network, `prefersIPv6` proves that IPv6
/// leaves the device by opening a TCP connection to Cloudflare's IPv6 resolver — the very range
/// that goes dark on cellular. Reachable keeps IPv6 first; unreachable prefers IPv4 while still
/// falling back to IPv6, because ordering only reorders addresses and never drops one.
enum AddressFamily {
  /// Cloudflare's public resolver: the same range the blackholed sources sit behind.
  static let probeHost = "2606:4700:4700::1111"
  static let probePort: UInt16 = 443

  /// Long enough to cross the Pacific, short enough that one request still has budget left.
  static let probeTimeout: TimeInterval = 1.2

  private static let lock = NSLock()
  private static var measured: Bool?
  private static var watcher: NWPathMonitor?

  /// Test seam: answers `prefersIPv6` without touching the network, `nil` restores measuring.
  static var forced: Bool? {
    get { lock.lock(); defer { lock.unlock() }; return imposed }
    set { lock.lock(); imposed = newValue; lock.unlock() }
  }
  private static var imposed: Bool?

  /// True when IPv6 answers, false when it is missing or blackholed. Measured at most once.
  static func prefersIPv6() -> Bool {
    lock.lock()
    if let imposed { lock.unlock(); return imposed }
    if let measured { lock.unlock(); return measured }
    lock.unlock()
    let value = measure()
    lock.lock()
    measured = value
    lock.unlock()
    NSLog("[net] IPv6 \(value ? "reachable, trying IPv6 first" : "unreachable, trying IPv4 first")")
    return value
  }

  /// Forgets the measurement; the next question measures again.
  static func invalidate() {
    lock.lock(); measured = nil; lock.unlock()
  }

  /// Measures off the main thread at launch, and again whenever the link changes.
  static func warm() {
    DispatchQueue.global(qos: .utility).async { _ = prefersIPv6() }
    watch()
  }

  private static func watch() {
    lock.lock()
    let started = watcher != nil
    lock.unlock()
    if started { return }
    let monitor = NWPathMonitor()
    monitor.pathUpdateHandler = { _ in
      AddressFamily.invalidate()
      DispatchQueue.global(qos: .utility).async { _ = AddressFamily.prefersIPv6() }
    }
    monitor.start(queue: DispatchQueue(label: "lumi.ipv6-watch"))
    lock.lock(); watcher = monitor; lock.unlock()
  }

  /// A global IPv6 address means the stack is configured; it does not mean packets survive the
  /// carrier, which is why `connectsOverIPv6` follows.
  private static func measure() -> Bool {
    hasRoutableIPv6() && connectsOverIPv6()
  }

  private static func hasRoutableIPv6() -> Bool {
    var addresses: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&addresses) == 0, let first = addresses else { return false }
    defer { freeifaddrs(first) }
    var current: UnsafeMutablePointer<ifaddrs>? = first
    while let item = current {
      current = item.pointee.ifa_next
      let name = String(cString: item.pointee.ifa_name)
      guard !name.hasPrefix("lo"), (item.pointee.ifa_flags & UInt32(IFF_UP)) != 0,
            let socket = item.pointee.ifa_addr, Int32(socket.pointee.sa_family) == AF_INET6 else { continue }
      let bytes = socket.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { pointer in
        withUnsafeBytes(of: pointer.pointee.sin6_addr) { Array($0) }
      }
      guard bytes.count == 16 else { continue }
      // Link-local fe80::/10 and unique-local fc00::/7 never leave the device.
      if bytes[0] == 0xFE && (bytes[1] & 0xC0) == 0x80 { continue }
      if (bytes[0] & 0xFE) == 0xFC { continue }
      return true
    }
    return false
  }

  private static func connectsOverIPv6() -> Bool {
    guard let address = IPv6Address(probeHost) else { return false }
    let connection = NWConnection(host: .ipv6(address), port: NWEndpoint.Port(rawValue: probePort)!, using: .tcp)
    let ready = DispatchSemaphore(value: 0)
    var reachable = false
    connection.stateUpdateHandler = { state in
      switch state {
      case .ready: reachable = true; ready.signal()
      case .failed, .cancelled: ready.signal()
      default: break
      }
    }
    connection.start(queue: DispatchQueue(label: "lumi.ipv6-probe"))
    if ready.wait(timeout: .now() + probeTimeout) == .timedOut { reachable = false }
    connection.cancel()
    return reachable
  }
}

/// The resolved address order for one host, given whether IPv6 answered the startup probe.
func orderedAddresses(_ addresses: [NWEndpoint.Host], preferIPv6: Bool) -> [NWEndpoint.Host] {
  guard addresses.count > 1 else { return addresses }
  var v4: [NWEndpoint.Host] = []
  var v6: [NWEndpoint.Host] = []
  for address in addresses {
    if case .ipv6 = address { v6.append(address) } else { v4.append(address) }
  }
  if v4.isEmpty || v6.isEmpty { return addresses }
  return preferIPv6 ? v6 + v4 : v4 + v6
}
