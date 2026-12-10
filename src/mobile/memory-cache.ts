const encoder = new TextEncoder()

export const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength

/** A byte- and entry-bounded LRU for mobile data. Expired entries are reclaimed during use. */
export class MemoryCache<T> {
  private readonly entries = new Map<string, { value: T; bytes: number; expires: number }>()
  private bytes = 0
  private pruneAt = 0

  constructor(private readonly maxEntries: number, private readonly maxBytes: number) {}

  get(key: string): T | undefined {
    const now = Date.now()
    this.prune(now)
    const entry = this.entries.get(key)
    if (!entry) return
    if (entry.expires <= now) { this.delete(key); return }
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: T, bytes: number, ttl = Infinity): void {
    const now = Date.now()
    this.prune(now)
    this.delete(key)
    if (bytes > this.maxBytes || ttl <= 0) return
    this.entries.set(key, { value, bytes, expires: now + ttl })
    this.bytes += bytes
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      this.delete(this.entries.keys().next().value!)
    }
  }

  delete(key: string): void {
    const entry = this.entries.get(key)
    if (entry) this.bytes -= entry.bytes
    this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
    this.bytes = 0
  }

  values(): T[] { return [...this.entries.values()].map(entry => entry.value) }

  private prune(now: number): void {
    if (now < this.pruneAt) return
    this.pruneAt = now + 15_000
    for (const [key, entry] of this.entries) if (entry.expires <= now) this.delete(key)
  }
}
