import { afterEach, describe, expect, test } from 'bun:test';

const entryUrl = new URL('../index.ts', import.meta.url).href;
const realFetch = globalThis.fetch;

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function jwt(payload: Record<string, unknown>): string {
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.sig`;
}

function expiredAuth(over: Record<string, unknown> = {}) {
  const expSec = Math.floor((Date.now() - 3_600_000) / 1000);
  return {
    type: 'oauth',
    access: jwt({ sub: 'u1', user_id: 'u1', exp: expSec }),
    refresh: 'ory_rt_seed',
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
  readonly input: unknown;
  readonly url: string;
  readonly init: any;
}

let calls: Captured[] = [];

function installFetch(handler: (url: string, init: any) => Response | undefined) {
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
    calls.push({ input, url, init });
    const response = handler(url, init ?? {});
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

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('T1 token refresh transport', () => {
  test('refresh hook calls the refresh endpoint with a URL string (default proxy mode)', async () => {
    const mod = await import(entryUrl);
    const plugin: any = await mod.QwenWorkAuthPlugin({ client: {} }, {});
    const newToken = jwt({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 });
    installFetch((url) =>
      url === REFRESH_URL
        ? json({
            data: {
              device_token: newToken,
              refresh_token: 'ory_rt_next',
              expires_in: 3600,
              refresh_token_expires_in: 86_400,
            },
          })
        : undefined,
    );

    const fields: any = await plugin.auth.refresh(expiredAuth());

    expect(calls.length).toBe(1);
    expect(typeof calls[0]!.input).toBe('string');
    expect(calls[0]!.url).toBe(REFRESH_URL);
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.headers['X-QwenWork-Version']).toBe('2.5.1');
    expect(calls[0]!.init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(calls[0]!.init.body)).toMatchObject({
      refresh_token: 'ory_rt_seed',
      target: 'c',
      client_id: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
      redirect_uri: 'qwenwork-cn://',
    });
    expect(fields.access).toBe(newToken);
    expect(fields.refresh).toBe('ory_rt_next');
    expect(fields.expires).toBeGreaterThan(Date.now());
    expect(fields.refreshTokenExpiresAt).toBeGreaterThan(Date.now());
  });

  test('refresh hook respects options.proxy=direct', async () => {
    const mod = await import(entryUrl);
    const plugin: any = await mod.QwenWorkAuthPlugin({ client: {} }, { proxy: 'direct' });
    const newToken = jwt({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 });
    installFetch((url) =>
      url === REFRESH_URL
        ? json({ data: { device_token: newToken, refresh_token: 'ory_rt_next', expires_in: 3600 } })
        : undefined,
    );

    await plugin.auth.refresh(expiredAuth());

    expect(calls.length).toBe(1);
    expect(typeof calls[0]!.input).toBe('string');
    expect(calls[0]!.url).toBe(REFRESH_URL);
    expect(calls[0]!.init.proxy).toBe('');
  });

  test('network failure surfaces as refresh network error, not Invalid URL', async () => {
    const mod = await import(entryUrl);
    const plugin: any = await mod.QwenWorkAuthPlugin({ client: {} }, {});
    installFetch(() => {
      throw new TypeError('fetch failed');
    });

    let caught: any;
    try {
      await plugin.auth.refresh(expiredAuth());
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeDefined();
    expect(String(caught.message)).toContain('Token 续期网络失败');
    expect(String(caught.message)).not.toContain('Invalid URL');
    expect(caught.signIn).toBeUndefined();
  });

  test('rejected refresh token marks the account as expired', async () => {
    const mod = await import(entryUrl);
    const plugin: any = await mod.QwenWorkAuthPlugin({ client: {} }, {});
    installFetch((url) => (url === REFRESH_URL ? new Response('{"error":"invalid_grant"}', { status: 401 }) : undefined));

    let caught: any;
    try {
      await plugin.auth.refresh(expiredAuth());
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeDefined();
    expect(caught.signIn).toBe('expired');
  });
});

describe('expired credential renewal paths route through the same transport', () => {
  test('token import flow renews an expired access token before verification', async () => {
    const mod = await import(entryUrl);
    const plugin: any = await mod.QwenWorkAuthPlugin({ client: {} }, {});
    const newToken = jwt({
      sub: 'u1',
      user_id: 'u1',
      username: 'tester',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    installFetch((url) => {
      if (url === REFRESH_URL) {
        return json({
          data: {
            device_token: newToken,
            refresh_token: 'ory_rt_next',
            expires_in: 3600,
            refresh_token_expires_in: 86_400,
          },
        });
      }
      if (url.includes('/api/v1/adapter/user/account-context')) {
        return json({
          data: {
            user: { id: 'u1', name: 'Tester', username: 'tester', email: 't@example.com', is_biz: false },
            plan: { pid: 'pro', name: '专业版', is_personal_version: true },
            quota: { total: 1000, used: 100 },
          },
        });
      }
      if (url.includes('/api/v1/adapter/user/wallets')) {
        return json({
          data: {
            daily_credits: { total_balance: 5 },
            monthly_credits: { total_balance: 0 },
            longterm_credits: { total_balance: 10 },
          },
        });
      }
      return undefined;
    });

    const imported = expiredAuth();
    const result: any = await plugin.auth.methods[2].authorize(
      { access: imported.access, refresh: imported.refresh },
      {},
    );

    const refreshCall = calls.find((c) => c.url === REFRESH_URL)!;
    expect(typeof refreshCall.input).toBe('string');
    expect(result.type).toBe('success');
    expect(result.access).toBe(newToken);
    expect(result.refresh).toBe('ory_rt_next');
    expect(result.expires).toBeGreaterThan(Date.now());
  });

  test('loader renews an expired T1 in-flight and persists the merged auth record', async () => {
    const mod = await import(entryUrl);
    const writes: any[] = [];
    const plugin: any = await mod.QwenWorkAuthPlugin(
      { client: { auth: { set: async (input: any) => void writes.push(input) } } },
      {},
    );
    const newToken = jwt({ sub: 'u1', user_id: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 });
    const t2Token = 't2-session-token';
    const sessionId = '11111111-1111-4111-8111-111111111111';
    installFetch((url, init) => {
      if (url === REFRESH_URL) {
        return json({
          data: {
            device_token: newToken,
            refresh_token: 'ory_rt_next',
            expires_in: 3600,
            refresh_token_expires_in: 86_400,
          },
        });
      }
      if (url.endsWith('/api/desktop-sessions')) {
        const body = init.body ? JSON.parse(init.body) : {};
        return json({
          access_token: t2Token,
          session_id: body.session_id ?? sessionId,
          base_url: 'https://api9.qwenwork.cn',
          expires_at_ms: Date.now() + 3_600_000,
          ttl_ms: 3_600_000,
        });
      }
      if (url.startsWith('https://api9.qwenwork.cn/v1/messages')) {
        return new Response('{"ok":true}', { status: 200 });
      }
      return undefined;
    });

    const auth = expiredAuth();
    const loader: any = await plugin.auth.loader(async () => auth);
    const response = await loader.fetch('https://gateway.qwenwork.cn/v1/messages?beta=true', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    expect(response.status).toBe(200);
    const refreshCall = calls.find((c) => c.url === REFRESH_URL)!;
    expect(typeof refreshCall.input).toBe('string');
    expect(writes.length).toBe(1);
    expect(writes[0].path.id).toBe('qwenwork');
    expect(writes[0].body.access).toBe(newToken);
    expect(writes[0].body.refresh).toBe('ory_rt_next');
    expect(writes[0].body.expires).toBeGreaterThan(Date.now());
    expect(writes[0].body.refreshTokenExpiresAt).toBeGreaterThan(Date.now());

    const target = calls.find((c) => c.url.startsWith('https://api9.qwenwork.cn/v1/messages'))!;
    const headers = new Headers(target.init.headers);
    expect(target.url).toBe('https://api9.qwenwork.cn/v1/messages?beta=true');
    expect(headers.get('authorization')).toBe(`Bearer ${t2Token}`);
  });
});
