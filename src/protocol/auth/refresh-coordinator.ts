/**
 * Single-flight coordinator for T1 refresh-token rotation.
 *
 * Refresh tokens are single-use: two concurrent renewals with the same token
 * would make one of them fail and log the account out. The coordinator keys
 * by a hash of the refresh token, shares one in-flight promise, and replays a
 * successful result briefly so racing callers converge on the same tokens.
 */

import crypto from 'node:crypto';
import type { StoredCredential } from './credentials.js';

/** Stable lock key derived from a refresh token; undefined when missing. */
export function refreshLockKey(
  credential: Pick<StoredCredential, 'refreshToken'>,
): string | undefined {
  const token = typeof credential.refreshToken === 'string' ? credential.refreshToken.trim() : '';
  if (token === '') return undefined;
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 32);
}

/** True when the refresh token itself is missing or past its expiry time. */
export function isRefreshTokenExpired(
  credential: Pick<StoredCredential, 'refreshToken' | 'refreshTokenExpiresAt'>,
  now = Date.now(),
): boolean {
  const token = typeof credential.refreshToken === 'string' ? credential.refreshToken.trim() : '';
  if (token === '') return true;
  const raw = credential.refreshTokenExpiresAt;
  if (raw === null || raw === undefined || raw === '') return false;
  const ts = Date.parse(String(raw));
  if (Number.isNaN(ts)) return false;
  return ts <= now;
}

export interface RefreshCoordinatorOptions {
  /** How long a successful result is replayed to later callers (ms). */
  readonly replayMs?: number;
  readonly now?: () => number;
}

export class RefreshCoordinator<T> {
  private readonly replayMs: number;
  private readonly now: () => number;
  private readonly inflight = new Map<string, Promise<T>>();
  private readonly resolved = new Map<string, { readonly at: number; readonly value: T }>();

  constructor(options: RefreshCoordinatorOptions = {}) {
    this.replayMs = options.replayMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.resolved.size;
  }

  get pending(): number {
    return this.inflight.size;
  }

  run(key: string, task: () => Promise<T>): Promise<T> {
    this.prune();
    const cached = this.resolved.get(key);
    if (cached !== undefined) return Promise.resolve(cached.value);
    const existing = this.inflight.get(key);
    if (existing !== undefined) return existing;

    const promise = Promise.resolve()
      .then(task)
      .then((value) => {
        this.resolved.set(key, { at: this.now(), value });
        return value;
      })
      .finally(() => {
        if (this.inflight.get(key) === promise) this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }

  clear(key: string): void {
    this.resolved.delete(key);
  }

  reset(): void {
    this.resolved.clear();
    this.inflight.clear();
  }

  prune(): void {
    const now = this.now();
    for (const [key, entry] of this.resolved) {
      if (now - entry.at >= this.replayMs) this.resolved.delete(key);
    }
  }
}
