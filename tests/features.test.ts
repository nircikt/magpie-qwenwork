import { afterEach, describe, expect, test } from 'bun:test';
import {
  RefreshCoordinator,
  isRefreshTokenExpired,
  refreshLockKey,
} from '../src/protocol/auth/refresh-coordinator.ts';
import { computeRefreshSkewMs } from '../src/protocol/auth/credentials.ts';
import { credentialToAuthFields, authToCredential } from '../lib.ts';
import {
  isNetworkReset,
  isPresendNetworkError,
  makeFetch,
} from '../src/protocol/transport.ts';
import { fingerprintToken } from '../src/protocol/http.ts';
import { UsageCache } from '../src/protocol/account/usage-cache.ts';
import {
  parseIdentitiesPayload,
  switchAuthIdentity,
} from '../src/protocol/auth/identities.ts';

const entryUrl = new URL('../index.ts', import.meta.url).href;
const realFetch = globalThis.fetch;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function jwt(payload: Record<string, unknown>): string {
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.sig`;
}

const futureSec = () => Math.floor(Date.now() / 1000) + 3600;

function expiredAuth(over: Record<string, unknown> = {}) {
  const expSec = Math.floor((Date.now() - 3_600_000) / 1000);
  return {
    type: 'oauth',
    access: jwt({ sub: 'u1', user_id: 'u1', exp: expSec }),
    refresh: 'rt-seed-1',
    expires: expSec * 1000,
    accountId: 'u@example.com',
    accountTarget: 'c',
    userId: 'u1',
    gatewayOrigin: 'https://gateway.qwenwork.cn',
    loginDeviceId: 'dev-1',
    loginMethod: 'device-flow',
    ...over,
  };
}

function freshAuth(over: Record<string, unknown> = {}) {
  const expSec = futureSec();
  return {
    type: 'oauth',
    access: jwt({ sub: 'u1', user_id: 'u1', exp: expSec }),
    refresh: 'rt-seed-1',
    expires: expSec * 1000,
    accountId: 'u@example.com',
    accountTarget: 'c',
    userId: 'u1',
    gatewayOrigin: 'https://gateway.qwenwork.cn',
    loginDeviceId: 'dev-1',
    loginMethod: 'device-flow',
    ...over,
  };
}

interface Captured {
  input: unknown;
  url: string;
  init: any;
}

let calls: Captured[] = [];

function installFetch(
  handler: (url: string, init: any) => Response | undefined | Promise<Response | undefined>,
) {
  calls = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : typeof input?.url === 'string'
            ? input.url
            : String(input);
    calls.push({ input, url, init: init ?? {} });
    const response = await handler(url, init ?? {});
    if (response !== undefined) return response;
    return new Response('unexpected', { status: 599 });
  }) as unknown as typeof fetch;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const REFRESH_URL = 'https://gateway.qwenwork.cn/api/v1/deviceToken/refresh';
const CATALOG_URL = 'https://gateway.qwenwork.cn/api/desktop/chat-modes';
const CONTEXT_URL = 'https://gateway.qwenwork.cn/api/v1/adapter/user/account-context';
const WALLETS_URL = 'https://gateway.qwenwork.cn/api/v1/adapter/user/wallets';

function refreshResponse(token: string, refresh: string): Response {
  return json({
    data: {
      device_token: token,
      refresh_token: refresh,
      expires_in: 3600,
      refresh_token_expires_in: 86_400,
    },
  });
}

function overviewHandler(url: string): Response | undefined {
  if (url.startsWith(CONTEXT_URL)) {
    return json({
      code: 'ok',
      data: {
        user: { id: 'u1', name: 'Tester', username: 'tester', email: 't@example.com', is_biz: false },
        plan: { pid: 'pro', name: 'Pro', is_personal_version: true },
        quota: { total: 1000, used: 100 },
      },
    });
  }
  if (url === WALLETS_URL) {
    return json({
      code: 'ok',
      data: {
        daily_credits: { total_balance: 5 },
        monthly_credits: { total_balance: 0 },
        longterm_credits: { total_balance: 10 },
      },
    });
  }
  return undefined;
}

function catalogPayload(displayName = 'Qwen4 Max') {
  return {
    schema_version: 2,
    catalog: [
      {
        key: 'qwen4-max',
        format: 'anthropic/messages',
        display_name: displayName,
        is_vl: true,
        is_reasoning: true,
        max_output_tokens: 131_072,
        price_factor: 1,
        context_config: { default: { token_count: 1_000_000, is_default: true } },
      },
    ],
  };
}

async function createPlugin(options: any = {}, client: any = {}) {
  const mod = await import(entryUrl);
  return mod.QwenWorkAuthPlugin({ client }, options) as Promise<any>;
}

async function captureError(fn: () => Promise<unknown>): Promise<any> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to reject');
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('RefreshCoordinator', () => {
  test('coalesces concurrent tasks for the same key into one run', async () => {
    const c = new RefreshCoordinator<number>();
    let runs = 0;
    const task = async () => {
      runs += 1;
      await sleep(5);
      return 42;
    };
    const p1 = c.run('k1', task);
    const p2 = c.run('k1', task);
    expect(c.pending).toBe(1);
    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toBe(42);
    expect(b).toBe(42);
    expect(runs).toBe(1);
    expect(c.pending).toBe(0);
    expect(c.size).toBe(1);
  });

  test('replays successful results within replayMs and clears on demand', async () => {
    let clock = 1000;
    const c = new RefreshCoordinator<number>({ replayMs: 100, now: () => clock });
    let n = 0;
    const task = async () => {
      n += 1;
      return n;
    };
    expect(await c.run('k', task)).toBe(1);
    expect(await c.run('k', task)).toBe(1);
    expect(n).toBe(1);
    expect(c.size).toBe(1);
    c.clear('k');
    expect(await c.run('k', task)).toBe(2);
    expect(n).toBe(2);
    clock += 100;
    expect(await c.run('k', task)).toBe(3);
    expect(n).toBe(3);
  });

  test('does not cache failures', async () => {
    const c = new RefreshCoordinator<number>();
    let attempts = 0;
    const fail = async () => {
      attempts += 1;
      throw new Error('boom');
    };
    await expect(c.run('k', fail)).rejects.toThrow('boom');
    expect(c.size).toBe(0);
    expect(c.pending).toBe(0);
    expect(
      await c.run('k', async () => {
        attempts += 1;
        return 7;
      }),
    ).toBe(7);
    expect(attempts).toBe(2);
  });

  test('derives a stable hashed lock key from the refresh token', () => {
    const key = refreshLockKey({ refreshToken: 'rt-alpha' });
    expect(key).toBeDefined();
    expect(/^[0-9a-f]{32}$/.test(key!)).toBe(true);
    expect(refreshLockKey({ refreshToken: '  rt-alpha  ' })).toBe(key!);
    expect(refreshLockKey({ refreshToken: 'rt-beta' })).not.toBe(key!);
    expect(refreshLockKey({ refreshToken: '' })).toBeUndefined();
    expect(refreshLockKey({ refreshToken: '   ' })).toBeUndefined();
  });

  test('detects missing or expired refresh tokens', () => {
    expect(isRefreshTokenExpired({ refreshToken: '', refreshTokenExpiresAt: null })).toBe(true);
    expect(isRefreshTokenExpired({ refreshToken: '   ', refreshTokenExpiresAt: null })).toBe(true);
    expect(isRefreshTokenExpired({ refreshToken: 'rt-x', refreshTokenExpiresAt: null })).toBe(false);
    expect(isRefreshTokenExpired({ refreshToken: 'rt-x', refreshTokenExpiresAt: '' as any })).toBe(false);
    expect(
      isRefreshTokenExpired(
        { refreshToken: 'rt-x', refreshTokenExpiresAt: '2020-01-01T00:00:00.000Z' },
        Date.parse('2026-01-01T00:00:00.000Z'),
      ),
    ).toBe(true);
    expect(
      isRefreshTokenExpired(
        { refreshToken: 'rt-x', refreshTokenExpiresAt: '2026-01-02T00:00:00.000Z' },
        Date.parse('2026-01-01T00:00:00.000Z'),
      ),
    ).toBe(false);
    expect(
      isRefreshTokenExpired({ refreshToken: 'rt-x', refreshTokenExpiresAt: 'not-a-date' }),
    ).toBe(false);
  });
});

describe('computeRefreshSkewMs', () => {
  test('scales with JWT lifetime and clamps to 60s..48h', () => {
    const tokenFor = (iat: number, exp: number) => jwt({ iat, exp });
    expect(
      computeRefreshSkewMs({ expiresAt: null, token: tokenFor(1_700_000_000, 1_700_001_000) }),
    ).toBe(300_000);
    expect(
      computeRefreshSkewMs({ expiresAt: null, token: tokenFor(1_700_000_000, 1_700_000_010) }),
    ).toBe(60_000);
    expect(
      computeRefreshSkewMs({
        expiresAt: null,
        token: tokenFor(1_700_000_000, 1_700_000_000 + 30 * 86_400),
      }),
    ).toBe(172_800_000);
    expect(computeRefreshSkewMs({ expiresAt: null, token: 'opaque-token' })).toBe(60_000);
  });
});

describe('credentialToAuthFields gatewayOrigin', () => {
  test('round-trips gatewayOrigin and omits it when absent', () => {
    const cred = authToCredential(freshAuth(), 'cn')!;
    expect(cred.gatewayOrigin).toBe('https://gateway.qwenwork.cn');
    const fields = credentialToAuthFields(cred);
    expect(fields.gatewayOrigin).toBe('https://gateway.qwenwork.cn');
    const again = authToCredential({ ...freshAuth(), ...fields }, 'cn')!;
    expect(again.gatewayOrigin).toBe('https://gateway.qwenwork.cn');

    const { gatewayOrigin: _drop, ...noOrigin } = freshAuth();
    const noOriginFields = credentialToAuthFields(authToCredential(noOrigin, 'cn')!);
    expect('gatewayOrigin' in noOriginFields).toBe(false);
  });
});

describe('transport', () => {
  test('classifies nested network errors', () => {
    const nestedReset = Object.assign(new TypeError('outer'), {
      cause: Object.assign(new Error('inner'), { cause: { code: 'ECONNRESET' } }),
    });
    expect(isNetworkReset(nestedReset)).toBe(true);
    const aborted = Object.assign(new Error('fetch failed'), { name: 'AbortError' });
    expect(isNetworkReset(aborted)).toBe(false);
    const refused = Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } });
    expect(isPresendNetworkError(refused)).toBe(true);
  });

  test('falls back to direct once for GET after a network reset', async () => {
    installFetch((_url, _init) => {
      if (calls.length === 1) {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('socket connection was closed'), { code: 'UND_ERR_SOCKET' }),
        });
      }
      return new Response('ok');
    });
    const f = makeFetch({});
    const res = await f('https://gateway.qwenwork.cn', 'https://gateway.qwenwork.cn/x', {
      method: 'GET',
    });
    expect(res.status).toBe(200);
    expect(calls.length).toBe(2);
    expect(calls[0].init.proxy).toBeUndefined();
    expect(calls[1].init.proxy).toBe('');
  });

  test('falls back to direct once for POST when connect is refused', async () => {
    installFetch((_url, _init) => {
      if (calls.length === 1) {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7897'), {
            code: 'ECONNREFUSED',
          }),
        });
      }
      return new Response('ok');
    });
    const f = makeFetch({});
    const res = await f('https://gateway.qwenwork.cn', 'https://gateway.qwenwork.cn/y', {
      method: 'POST',
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(calls.length).toBe(2);
    expect(calls[1].init.proxy).toBe('');
  });

  test('does not retry a POST whose socket closed after send', async () => {
    installFetch(() => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('socket connection was closed'), { code: 'UND_ERR_SOCKET' }),
      });
    });
    const f = makeFetch({});
    await expect(
      f('https://gateway.qwenwork.cn', 'https://gateway.qwenwork.cn/z', {
        method: 'POST',
        body: '{}',
      }),
    ).rejects.toThrow('fetch failed');
    expect(calls.length).toBe(1);
  });

  test('never retries an aborted GET', async () => {
    installFetch(() => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    const f = makeFetch({});
    await expect(
      f('https://gateway.qwenwork.cn', 'https://gateway.qwenwork.cn/x', { method: 'GET' }),
    ).rejects.toThrow('aborted');
    expect(calls.length).toBe(1);
  });

  test('proxy=direct always bypasses the host proxy', async () => {
    installFetch(() => new Response('ok'));
    const f = makeFetch({ proxy: 'direct' });
    const res = await f('https://gateway.qwenwork.cn', 'https://gateway.qwenwork.cn/x', {
      method: 'GET',
    });
    expect(res.status).toBe(200);
    expect(calls.length).toBe(1);
    expect(calls[0].init.proxy).toBe('');
  });

  test('proxy=proxy never falls back to a direct connection', async () => {
    installFetch(() => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: { code: 'ECONNREFUSED' },
      });
    });
    const f = makeFetch({ proxy: 'proxy' });
    await expect(
      f('https://gateway.qwenwork.cn', 'https://gateway.qwenwork.cn/x', { method: 'GET' }),
    ).rejects.toThrow('fetch failed');
    expect(calls.length).toBe(1);
    expect(calls[0].init.proxy).toBeUndefined();
  });
});

describe('fingerprintToken', () => {
  test('is a stable 16-hex digest', () => {
    const a = fingerprintToken('token-alpha');
    expect(/^[0-9a-f]{16}$/.test(a)).toBe(true);
    expect(fingerprintToken('token-alpha')).toBe(a);
    expect(fingerprintToken('token-beta')).not.toBe(a);
  });
});

describe('UsageCache', () => {
  test('coalesces concurrent loads and serves results within ttlMs', async () => {
    let t = 1000;
    const cache = new UsageCache<number>({ ttlMs: 100, failureTtlMs: 50, now: () => t });
    let n = 0;
    const loader = async () => {
      n += 1;
      await sleep(5);
      return n;
    };
    const [a, b] = await Promise.all([cache.get('k', loader), cache.get('k', loader)]);
    expect(a).toBe(1);
    expect(b).toBe(1);
    expect(n).toBe(1);
    expect(cache.size).toBe(1);
    expect(cache.pending).toBe(0);
    expect(await cache.get('k', loader)).toBe(1);
    expect(n).toBe(1);
    t += 100;
    expect(await cache.get('k', loader)).toBe(2);
    expect(n).toBe(2);
  });

  test('serves short-lived cached failures unless shouldCacheError opts out', async () => {
    let t = 1000;
    const cache = new UsageCache<number>({ ttlMs: 100, failureTtlMs: 50, now: () => t });
    let n = 0;
    const failing = async (): Promise<number> => {
      n += 1;
      throw new Error('boom');
    };
    await expect(cache.get('k', failing)).rejects.toThrow('boom');
    await expect(cache.get('k', failing)).rejects.toThrow('boom');
    expect(n).toBe(1);
    t += 50;
    expect(await cache.get('k', async () => { n += 1; return 9; })).toBe(9);
    expect(n).toBe(2);

    let m = 0;
    const cache2 = new UsageCache<number>({ ttlMs: 100, failureTtlMs: 50, now: () => t });
    const failing2 = async (): Promise<number> => {
      m += 1;
      throw new Error('nope');
    };
    await expect(
      cache2.get('k', failing2, { shouldCacheError: () => false }),
    ).rejects.toThrow('nope');
    await expect(
      cache2.get('k', failing2, { shouldCacheError: () => false }),
    ).rejects.toThrow('nope');
    expect(m).toBe(2);
  });

  test('ttlMs<=0 disables storage but still coalesces in-flight loads', async () => {
    const cache = new UsageCache<number>({ ttlMs: 0, now: () => 1000 });
    let n = 0;
    const loader = async () => {
      n += 1;
      await sleep(5);
      return n;
    };
    const [a, b] = await Promise.all([cache.get('k', loader), cache.get('k', loader)]);
    expect(a).toBe(1);
    expect(b).toBe(1);
    expect(await cache.get('k', loader)).toBe(2);
    expect(cache.size).toBe(0);
  });
});

describe('plugin auth.refresh', () => {
  test('rejects an expired refresh token before calling the network', async () => {
    const plugin = await createPlugin();
    installFetch(() => undefined);
    const auth = freshAuth({ refreshTokenExpiresAt: Date.now() - 1000 });
    const caught = await captureError(() => plugin.auth.refresh(auth));
    expect(caught.signIn).toBe('expired');
    expect(calls.length).toBe(0);
  });

  test('coalesces concurrent renewals for the same refresh token', async () => {
    const plugin = await createPlugin();
    const newToken = jwt({ sub: 'u1', user_id: 'u1', exp: futureSec(), jti: 'renewed-1' });
    installFetch(async (url) => {
      if (url === REFRESH_URL) {
        await sleep(10);
        return refreshResponse(newToken, 'rt-single-1');
      }
      return undefined;
    });
    const auth = freshAuth();
    const [a, b] = await Promise.all([plugin.auth.refresh(auth), plugin.auth.refresh(auth)]);
    expect(calls.filter((c) => c.url === REFRESH_URL).length).toBe(1);
    expect(a.access).toBe(newToken);
    expect(b.access).toBe(newToken);
    expect(a.refresh).toBe('rt-single-1');
    expect(b.refresh).toBe('rt-single-1');
  });

  test('returns undefined when there is no refresh token', async () => {
    const plugin = await createPlugin();
    installFetch(() => undefined);
    const auth = freshAuth({ refresh: '' });
    expect(await plugin.auth.refresh(auth)).toBeUndefined();
    expect(calls.length).toBe(0);
  });
});

describe('plugin auth.usage', () => {
  test('coalesces and caches quota responses and sends the bearer token', async () => {
    const plugin = await createPlugin();
    installFetch(async (url) => {
      await sleep(5);
      return overviewHandler(url);
    });
    const auth = freshAuth();
    const getAuth = async () => auth;
    const [u1, u2] = await Promise.all([plugin.auth.usage(getAuth), plugin.auth.usage(getAuth)]);
    expect(calls.length).toBe(2);
    expect(u1.windows.length).toBe(4);
    expect(u2.windows).toEqual(u1.windows);
    expect(u1.windows[0].name).toBe('订阅积分');
    await plugin.auth.usage(getAuth);
    expect(calls.length).toBe(2);
    const contextCalls = calls.filter((c) => c.url.startsWith(CONTEXT_URL));
    expect(contextCalls.length).toBe(1);
    expect(new Headers(contextCalls[0].init.headers).get('authorization')).toBe(
      `Bearer ${auth.access}`,
    );
  });

  test('usageCacheMs=0 disables caching', async () => {
    const plugin = await createPlugin({ usageCacheMs: 0 });
    installFetch((url) => overviewHandler(url));
    const auth = freshAuth();
    const getAuth = async () => auth;
    await plugin.auth.usage(getAuth);
    await plugin.auth.usage(getAuth);
    expect(calls.length).toBe(4);
  });

  test('auth failures are reported as expired and not cached', async () => {
    const plugin = await createPlugin();
    installFetch(() => new Response('{"code":"unauthorized"}', { status: 401 }));
    const auth = freshAuth({ refresh: '' });
    const getAuth = async () => auth;
    const first = await plugin.auth.usage(getAuth);
    expect(first.signIn).toBe('expired');
    expect(first.windows).toEqual([]);
    expect(calls.length).toBe(2);
    const second = await plugin.auth.usage(getAuth);
    expect(second.signIn).toBe('expired');
    expect(calls.length).toBe(4);
  });

  test('renews an expired T1 before fetching quota and persists it', async () => {
    const writes: any[] = [];
    const plugin = await createPlugin({}, { auth: { set: async (arg: any) => writes.push(arg) } });
    const newToken = jwt({ sub: 'u1', user_id: 'u1', exp: futureSec(), jti: 'renewed-8' });
    installFetch((url) => {
      if (url === REFRESH_URL) return refreshResponse(newToken, 'rt-renewed-8');
      return overviewHandler(url);
    });
    const auth = expiredAuth();
    const usage = await plugin.auth.usage(async () => auth);
    expect(usage.windows.length).toBe(4);
    expect(calls.filter((c) => c.url === REFRESH_URL).length).toBe(1);
    const apiCalls = calls.filter(
      (c) => c.url.startsWith(CONTEXT_URL) || c.url === WALLETS_URL,
    );
    expect(apiCalls.length).toBe(2);
    for (const c of apiCalls) {
      expect(new Headers(c.init.headers).get('authorization')).toBe(`Bearer ${newToken}`);
    }
    expect(writes.length).toBe(1);
    expect(writes[0].path).toEqual({ id: 'qwenwork' });
    expect(writes[0].body.access).toBe(newToken);
    expect(writes[0].body.refresh).toBe('rt-renewed-8');
    expect(writes[0].body.expires).toBeGreaterThan(Date.now());
    expect(writes[0].body.gatewayOrigin).toBe('https://gateway.qwenwork.cn');
  });

  test('reactively renews once on a 401 and retries the call', async () => {
    const writes: any[] = [];
    const plugin = await createPlugin({}, { auth: { set: async (arg: any) => writes.push(arg) } });
    const auth = freshAuth();
    const newToken = jwt({ sub: 'u1', user_id: 'u1', exp: futureSec(), jti: 'renewed-9' });
    installFetch((url, init) => {
      if (url === REFRESH_URL) return refreshResponse(newToken, 'rt-rotated-9');
      if (url.startsWith(CONTEXT_URL) || url === WALLETS_URL) {
        const header = new Headers(init.headers).get('authorization');
        if (header === `Bearer ${auth.access}`) {
          return new Response('{"code":"unauthorized"}', { status: 401 });
        }
        return overviewHandler(url);
      }
      return undefined;
    });
    const usage = await plugin.auth.usage(async () => auth);
    expect(usage.windows.length).toBe(4);
    expect(calls.filter((c) => c.url === REFRESH_URL).length).toBe(1);
    const apiCalls = calls.filter(
      (c) => c.url.startsWith(CONTEXT_URL) || c.url === WALLETS_URL,
    );
    expect(apiCalls.length).toBe(4);
    expect(writes.length).toBe(1);
    expect(writes[0].body.access).toBe(newToken);
    expect(writes[0].body.refresh).toBe('rt-rotated-9');
  });
});

describe('plugin provider.models', () => {
  const provider = { models: { fallback: { name: 'Fallback' } } };

  test('fetches the live catalog once and serves it from cache', async () => {
    const plugin = await createPlugin();
    installFetch((url) => (url === CATALOG_URL ? json(catalogPayload()) : undefined));
    const auth = freshAuth();
    const result = await plugin.provider.models(provider, { auth });
    expect(result['qwen4-max'].name).toBe('Qwen4 Max');
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe(CATALOG_URL);
    expect(new Headers(calls[0].init.headers).get('authorization')).toBe(`Bearer ${auth.access}`);
    await plugin.provider.models(provider, { auth });
    expect(calls.length).toBe(1);
  });

  test('serves stale catalog and revalidates in the background', async () => {
    let nowMs = Date.now();
    let version = 'Qwen4 Max';
    const plugin = await createPlugin({ now: () => nowMs, catalogTtlMs: 1000 });
    installFetch((url) => (url === CATALOG_URL ? json(catalogPayload(version)) : undefined));
    const auth = freshAuth();
    const first = await plugin.provider.models(provider, { auth });
    expect(first['qwen4-max'].name).toBe('Qwen4 Max');
    nowMs += 2000;
    version = 'Qwen4 Max v2';
    const stale = await plugin.provider.models(provider, { auth });
    expect(stale['qwen4-max'].name).toBe('Qwen4 Max');
    await sleep(25);
    const fresh = await plugin.provider.models(provider, { auth });
    expect(fresh['qwen4-max'].name).toBe('Qwen4 Max v2');
    expect(calls.filter((c) => c.url === CATALOG_URL).length).toBe(2);
  });

  test('falls back to provider models when the catalog endpoint fails', async () => {
    const plugin = await createPlugin();
    installFetch(() => new Response('boom', { status: 500 }));
    const result = await plugin.provider.models(provider, { auth: freshAuth() });
    expect(result).toBe(provider.models);
  });

  test('reports an expired sign-in on 401 without a refresh token', async () => {
    const plugin = await createPlugin();
    installFetch(() => new Response('{"code":"unauthorized"}', { status: 401 }));
    const caught = await captureError(() =>
      plugin.provider.models(provider, { auth: freshAuth({ refresh: '' }) }),
    );
    expect(caught.signIn).toBe('expired');
    expect(calls.length).toBe(1);
  });

  test('renews an expired T1 before fetching the catalog and persists it', async () => {
    const writes: any[] = [];
    const plugin = await createPlugin({}, { auth: { set: async (arg: any) => writes.push(arg) } });
    const newToken = jwt({ sub: 'u1', user_id: 'u1', exp: futureSec(), jti: 'renewed-4' });
    installFetch((url) => {
      if (url === REFRESH_URL) return refreshResponse(newToken, 'rt-catalog-4');
      if (url === CATALOG_URL) {
        return json({
          schema_version: 2,
          catalog: [
            {
              key: 'qwen4-max',
              format: 'openai/chat-completions',
              display_name: 'Qwen4 Max',
              max_output_tokens: 4096,
            },
          ],
        });
      }
      return undefined;
    });
    const result = await plugin.provider.models(provider, { auth: expiredAuth() });
    expect(result['qwen4-max'].name).toBe('Qwen4 Max');
    expect(result['qwen4-max'].provider).toEqual({ npm: '@ai-sdk/openai-compatible' });
    expect(result['qwen4-max'].limit.output).toBe(4096);
    expect(calls.filter((c) => c.url === REFRESH_URL).length).toBe(1);
    const catalogCalls = calls.filter((c) => c.url === CATALOG_URL);
    expect(catalogCalls.length).toBe(1);
    expect(new Headers(catalogCalls[0].init.headers).get('authorization')).toBe(
      `Bearer ${newToken}`,
    );
    expect(writes.length).toBe(1);
    expect(writes[0].body.refresh).toBe('rt-catalog-4');
  });

  test('catalogTtlMs=0 disables caching', async () => {
    const plugin = await createPlugin({ catalogTtlMs: 0 });
    installFetch((url) => (url === CATALOG_URL ? json(catalogPayload()) : undefined));
    const auth = freshAuth();
    await plugin.provider.models(provider, { auth });
    await plugin.provider.models(provider, { auth });
    expect(calls.length).toBe(2);
  });

  test('returns provider models without a credential', async () => {
    const plugin = await createPlugin();
    installFetch(() => undefined);
    const result = await plugin.provider.models(provider, {});
    expect(result).toBe(provider.models);
    expect(calls.length).toBe(0);
  });
});

describe('identities', () => {
  test('parses identities and marks the current one', () => {
    const cred = authToCredential(freshAuth(), 'cn')!;
    const payload = {
      code: 'ok',
      data: {
        identities: [
          {
            user_id: 'u1',
            org_type: 'personal',
            username: 'tester',
            status: 'active',
            has_active_plan: true,
          },
          {
            user_id: 'u1',
            org_id: 'org-1',
            team_id: 'team-1',
            org_type: 'enterprise',
            username: 'tester',
            role: 'admin',
          },
          { user_id: '', username: 'skip' },
        ],
      },
    };
    const list = parseIdentitiesPayload(payload, cred);
    expect(list.length).toBe(2);
    expect(list[0].target).toBe('c');
    expect(list[0].current).toBe(true);
    expect(list[0].hasActivePlan).toBe(true);
    expect(list[1].target).toBe('biz');
    expect(list[1].current).toBe(false);
    expect(list[1].orgId).toBe('org-1');
    expect(list[1].teamId).toBe('team-1');
    expect(list[1].role).toBe('admin');
  });

  test('switches to a business identity and normalizes the new credential', async () => {
    const cred = authToCredential(freshAuth(), 'cn')!;
    const newToken = jwt({
      sub: 'u1',
      user_id: 'u1',
      username: 'tester',
      exp: futureSec(),
      jti: 'sw-1',
    });
    const requests: Array<{ endpoint: string; url: string; init: any }> = [];
    const fetchImpl = async (endpoint: string, url: string, init: any) => {
      requests.push({ endpoint, url, init });
      return json({
        code: 'ok',
        data: {
          access_token: newToken,
          refresh_token: 'rt-switch-2',
          identity: { org_id: 'org-1', team_id: 'team-1' },
        },
      });
    };
    const next = await switchAuthIdentity({
      siteId: 'cn',
      endpoint: 'https://gateway.qwenwork.cn',
      credential: cred,
      target: { target: 'biz', teamId: 'team-1', orgId: 'org-1' },
      fetchImpl,
    });
    expect(requests.length).toBe(1);
    expect(requests[0].url).toBe('https://gateway.qwenwork.cn/api/v1/adapter/auth/switch');
    expect(requests[0].init.method).toBe('POST');
    expect(JSON.parse(requests[0].init.body)).toEqual({ target: 'biz', team_id: 'team-1' });
    expect(new Headers(requests[0].init.headers).get('authorization')).toBe(`Bearer ${cred.token}`);
    expect(next.token).toBe(newToken);
    expect(next.loginMethod).toBe('identity-switch');
    expect(next.refreshToken).toBe('rt-switch-2');
    expect(next.accountTarget).toBe('biz');
    expect(next.user.teamId).toBe('team-1');
    expect(next.user.organizationId).toBe('org-1');
    expect(next.gatewayOrigin).toBe('https://gateway.qwenwork.cn');
  });

  test('switches back to the personal identity and clears org/team', async () => {
    const base = authToCredential(
      freshAuth({ accountTarget: 'biz', organizationId: 'org-1', teamId: 'team-1' }),
      'cn',
    )!;
    const cToken = jwt({ sub: 'u1', user_id: 'u1', exp: futureSec(), jti: 'sw-2' });
    let request: any;
    const fetchImpl = async (_endpoint: string, _url: string, init: any) => {
      request = { init };
      return json({
        code: 'ok',
        data: {
          access_token: cToken,
          identity: { org_id: 'org-1', team_id: 'team-1' },
        },
      });
    };
    const next = await switchAuthIdentity({
      siteId: 'cn',
      endpoint: 'https://gateway.qwenwork.cn',
      credential: base,
      target: { target: 'c' },
      fetchImpl,
    });
    expect(JSON.parse(request.init.body)).toEqual({ target: 'c' });
    expect(next.token).toBe(cToken);
    expect(next.accountTarget).toBe('c');
    expect(next.user.teamId).toBeNull();
    expect(next.user.organizationId).toBeNull();
    expect(next.refreshToken).toBe(base.refreshToken);
    expect(next.gatewayOrigin).toBe('https://gateway.qwenwork.cn');
  });

  test('rejects a business switch without teamId before any request', async () => {
    const cred = authToCredential(freshAuth(), 'cn')!;
    let requestCount = 0;
    const fetchImpl = async () => {
      requestCount += 1;
      return json({ code: 'ok', data: {} });
    };
    const caught = await captureError(() =>
      switchAuthIdentity({
        siteId: 'cn',
        endpoint: 'https://gateway.qwenwork.cn',
        credential: cred,
        target: { target: 'biz' },
        fetchImpl,
      }),
    );
    expect(String(caught.message)).toContain('teamId');
    expect(requestCount).toBe(0);
  });
});
