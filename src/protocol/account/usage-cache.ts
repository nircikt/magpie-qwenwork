/**
 * Short-lived cache for account usage/quota responses with in-flight
 * coalescing and a shorter negative TTL for non-auth failures.
 */

export interface UsageCacheOptions {
  readonly ttlMs?: number;
  readonly failureTtlMs?: number;
  readonly now?: () => number;
}

export interface UsageCacheGetOptions {
  readonly shouldCacheError?: (error: unknown) => boolean;
}

export class UsageCache<T> {
  private readonly ttlMs: number;
  private readonly failureTtlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, { readonly at: number; readonly value: T }>();
  private readonly failures = new Map<string, { readonly at: number; readonly error: unknown }>();
  private readonly inflight = new Map<string, Promise<T>>();

  constructor(options: UsageCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.failureTtlMs = options.failureTtlMs ?? 5_000;
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  get pending(): number {
    return this.inflight.size;
  }

  get(key: string, loader: () => Promise<T>, opts: UsageCacheGetOptions = {}): Promise<T> {
    if (this.ttlMs > 0) {
      const cached = this.entries.get(key);
      if (cached !== undefined) {
        if (this.now() - cached.at < this.ttlMs) return Promise.resolve(cached.value);
        this.entries.delete(key);
      }
      if (this.failureTtlMs > 0) {
        const failure = this.failures.get(key);
        if (failure !== undefined) {
          if (this.now() - failure.at < this.failureTtlMs) return Promise.reject(failure.error);
          this.failures.delete(key);
        }
      }
    }

    const existing = this.inflight.get(key);
    if (existing !== undefined) return existing;

    const shouldCacheError = opts.shouldCacheError ?? (() => true);
    const promise = Promise.resolve()
      .then(loader)
      .then(
        (value) => {
          if (this.ttlMs > 0) {
            this.entries.set(key, { at: this.now(), value });
            this.failures.delete(key);
          }
          return value;
        },
        (error) => {
          if (this.ttlMs > 0 && this.failureTtlMs > 0 && shouldCacheError(error)) {
            this.failures.set(key, { at: this.now(), error });
          }
          throw error;
        },
      )
      .finally(() => {
        if (this.inflight.get(key) === promise) this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }

  clear(): void {
    this.entries.clear();
    this.failures.clear();
  }
}
