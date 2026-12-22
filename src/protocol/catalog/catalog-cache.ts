/**
 * TTL cache for the mapped model catalog with stale-while-revalidate support
 * and per-key in-flight coalescing.
 */

export interface CatalogCacheOptions {
  readonly ttlMs?: number;
  readonly now?: () => number;
}

export interface CatalogCacheEntry<T> {
  readonly value: T;
  readonly at: number;
}

export class CatalogCache<T> {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CatalogCacheEntry<T>>();
  private readonly inflight = new Map<string, Promise<T>>();

  constructor(options: CatalogCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 600_000;
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): CatalogCacheEntry<T> | undefined {
    return this.entries.get(key);
  }

  isFresh(key: string): boolean {
    if (this.ttlMs <= 0) return false;
    const entry = this.entries.get(key);
    if (entry === undefined) return false;
    return this.now() - entry.at < this.ttlMs;
  }

  set(key: string, value: T): void {
    if (this.ttlMs <= 0) return;
    this.entries.set(key, { value, at: this.now() });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  singleflight(key: string, loader: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing !== undefined) return existing;
    const promise = Promise.resolve()
      .then(loader)
      .finally(() => {
        if (this.inflight.get(key) === promise) this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }
}
