/**
 * Bounded LRU cache enforcing both entry count and approximate byte size caps.
 * Uses Map insertion order for O(1) lookup, promotion, and eviction.
 */
export class BoundedLRUCache<K, V> {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly sizeOf: (value: V) => number;
  private readonly map = new Map<K, { value: V; bytes: number }>();
  private totalBytes = 0;

  constructor(opts: {
    maxEntries: number;
    maxBytes: number;
    sizeOf: (value: V) => number;
  }) {
    this.maxEntries = Math.max(1, opts.maxEntries);
    this.maxBytes = Math.max(1, opts.maxBytes);
    this.sizeOf = opts.sizeOf;
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    // Promote to most-recently-used.
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V): void {
    const bytes = Math.max(1, this.sizeOf(value));
    if (bytes > this.maxBytes) {
      // Single item exceeds total byte budget: do not cache or thrash existing entries.
      return;
    }

    const existing = this.map.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.map.delete(key);
    }

    this.map.set(key, { value, bytes });
    this.totalBytes += bytes;

    while (this.map.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.map.entries().next();
      if (oldest.done) break;
      const [oldestKey, oldestEntry] = oldest.value;
      this.map.delete(oldestKey);
      this.totalBytes -= oldestEntry.bytes;
    }
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  get size(): number {
    return this.map.size;
  }

  get byteSize(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }
}
