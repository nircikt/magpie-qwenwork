import { afterEach, describe, expect, test } from 'bun:test';
import {
  DAILY_CHECKIN_CLAIM_PATH,
  DAILY_CHECKIN_STATUS_PATH,
  dailyWalletCredits,
  nextShanghaiMidnight,
  parseDailyClaim,
  parseDailyCheckinStatus,
  runGrowthCardCheckin,
} from '../src/protocol/account/checkin.ts';
import { QwenErrorCode } from '../src/protocol/errors.ts';

const entryUrl = new URL('../index.ts', import.meta.url).href;
const realFetch = globalThis.fetch;
const GATEWAY = 'https://gateway.qwenwork.cn';
const STATUS_URL = `${GATEWAY}${DAILY_CHECKIN_STATUS_PATH}`;
const CLAIM_URL = `${GATEWAY}${DAILY_CHECKIN_CLAIM_PATH}`;
const WALLETS_URL = `${GATEWAY}/api/v1/adapter/user/wallets`;
const REFRESH_URL = `${GATEWAY}/api/v1/deviceToken/refresh`;
const TEST_NOW = Date.parse('2026-12-23T04:00:00Z');
const TEST_UNTIL = '2026-12-23T16:00:00.000Z';
const testClock = () => TEST_NOW;
const webFetch = (
  _endpoint: string,
  url: string,
  init: RequestInit,
): Promise<Response> => globalThis.fetch(url, init);

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function jwt(expSec: number): string {
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: 'u1', user_id: 'u1', exp: expSec })}.sig`;
}

function freshAuth(over: Record<string, unknown> = {}) {
  const expSec = Math.floor(TEST_NOW / 1000) + 3600;
  return {
    type: 'oauth',
    access: jwt(expSec),
    refresh: 'rt-checkin-1',
    expires: expSec * 1000,
    accountId: 'u@example.com',
    accountTarget: 'c',
    userId: 'u1',
    gatewayOrigin: GATEWAY,
    loginDeviceId: 'dev-checkin',
    loginMethod: 'device-flow',
    ...over,
  };
}

function expiredAuth(over: Record<string, unknown> = {}) {
  const expSec = Math.floor(TEST_NOW / 1000) - 3600;
  return freshAuth({ ...over, access: jwt(expSec), expires: expSec * 1000 });
}

interface Captured {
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
    calls.push({ url, init: init ?? {} });
    const response = await handler(url, init ?? {});
    return response ?? new Response('unexpected', { status: 599 });
  }) as unknown as typeof fetch;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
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

describe('checkin helpers', () => {
  test('nextShanghaiMidnight resolves UTC+8 day boundaries', () => {
    expect(new Date(nextShanghaiMidnight(Date.parse('2026-12-23T00:00:00Z'))).toISOString()).toBe(
      '2026-12-23T16:00:00.000Z',
    );
    expect(new Date(nextShanghaiMidnight(Date.parse('2026-12-23T15:59:59Z'))).toISOString()).toBe(
      '2026-12-23T16:00:00.000Z',
    );
    expect(new Date(nextShanghaiMidnight(Date.parse('2026-12-23T16:00:00Z'))).toISOString()).toBe(
      '2026-12-24T16:00:00.000Z',
    );
  });

  test('dailyWalletCredits sums wallets expiring at the next UTC+8 midnight', () => {
    const now = Date.parse('2026-12-23T04:00:00Z');
    const payload = {
      code: 'ok',
      data: {
        active_wallets: {
          wallets: [
            { balance: 100, valid_to: '2026-12-24 00:00:00' },
            { balance: 50, valid_to: '2026-12-24T00:00:00+08:00' },
            { balance: 2000, valid_to: '2027-03-01 00:00:00' },
            { balance: -5, valid_to: '2026-12-24 00:00:00' },
          ],
        },
        daily_credits: { total_balance: 999 },
      },
    };
    expect(dailyWalletCredits(payload, now)).toBe(150);
  });

  test('dailyWalletCredits falls back to daily_credits when no wallet expiry matches', () => {
    const now = Date.parse('2026-12-23T04:00:00Z');
    expect(dailyWalletCredits({ data: { daily_credits: { total_balance: 100 } } }, now)).toBe(100);
    expect(dailyWalletCredits({ data: { active_wallets: { wallets: [] } } }, now)).toBe(0);
    expect(dailyWalletCredits(null, now)).toBe(0);
  });

  test('parses growth-card status and claim documents', () => {
    const status = parseDailyCheckinStatus({
      code: 'ok',
      data: {
        status: 'claimable',
        rewardCredits: 100,
        currentStreakDays: 3,
        totalClaimDays: 9,
        nextClaimAt: 1798022400000,
      },
    });
    expect(status).toEqual({
      status: 'CLAIMABLE',
      rewardCredits: 100,
      currentStreakDays: 3,
      totalClaimDays: 9,
      nextClaimAt: 1798022400000,
    });
    expect(
      parseDailyCheckinStatus({ data: { next_claim_at: '2026-12-24T16:00:00.000Z' } }).nextClaimAt,
    ).toBe(Date.parse('2026-12-24T16:00:00.000Z'));
    expect(
      parseDailyClaim({ data: { result: 'CLAIMED', reward_credits: 120 } }),
    ).toMatchObject({ result: 'CLAIMED', rewardCredits: 120 });
  });
});

describe('growth-card check-in', () => {
  const nowMs = Date.parse('2026-12-23T04:00:00Z');
  const until = '2026-12-23T16:00:00.000Z';
  const base = {
    siteId: 'cn' as const,
    endpoint: GATEWAY,
    token: 'at-checkin-1',
    fetchImpl: webFetch,
    nowMs,
  };

  test('claims a CLAIMABLE campaign with growth-card headers', async () => {
    installFetch((url) => {
      if (url === STATUS_URL) {
        return json({ code: 'ok', data: { status: 'CLAIMABLE', rewardCredits: 100, currentStreakDays: 2 } });
      }
      if (url === CLAIM_URL) {
        return json({ code: 'ok', data: { result: 'CLAIMED', rewardCredits: 100 } });
      }
      return undefined;
    });
    const outcome = await runGrowthCardCheckin(base);
    expect(outcome).toEqual({
      kind: 'result',
      result: {
        outcome: 'claimed',
        credit: 100,
        streak: 2,
        until,
        message: '签到成功，获得 100 积分',
      },
    });
    expect(calls.map((c) => c.url)).toEqual([STATUS_URL, CLAIM_URL]);
    expect(calls[0].init.method).toBe('GET');
    expect(calls[1].init.method).toBe('POST');
    expect(calls[0].init.headers['User-Agent']).toBe('QoderWork');
    expect(calls[0].init.headers.Authorization).toBe('Bearer at-checkin-1');
    expect(calls[0].init.headers['X-QwenWork-Version']).toBeTruthy();
  });

  test('maps ALREADY_CLAIMED and CLAIMED_TODAY to done without extra claim', async () => {
    installFetch((url) => {
      if (url === STATUS_URL) {
        return json({ code: 'ok', data: { status: 'CLAIMABLE', rewardCredits: 100, currentStreakDays: 4 } });
      }
      if (url === CLAIM_URL) return json({ code: 'ok', data: { result: 'ALREADY_CLAIMED' } });
      return undefined;
    });
    const first = await runGrowthCardCheckin(base);
    expect(first).toEqual({
      kind: 'result',
      result: { outcome: 'done', until, message: '今天已签到' },
    });
    expect(calls.map((c) => c.url)).toEqual([STATUS_URL, CLAIM_URL]);

    installFetch((url) => {
      if (url === STATUS_URL) {
        return json({ code: 'ok', data: { status: 'CLAIMED_TODAY', rewardCredits: 100, currentStreakDays: 4 } });
      }
      return undefined;
    });
    const second = await runGrowthCardCheckin(base);
    expect(second).toEqual({
      kind: 'result',
      result: { outcome: 'done', streak: 4, until, message: '今日已签到，获得 100 积分' },
    });
    expect(calls.map((c) => c.url)).toEqual([STATUS_URL]);
  });

  test('maps inactive campaign states', async () => {
    for (const [status, message] of [
      ['DISABLED', '签到活动未开放'],
      ['NOT_STARTED', '签到活动未开始'],
      ['ENDED', '签到活动已结束'],
      ['SOMETHING_ELSE', '签到活动状态：SOMETHING_ELSE'],
    ]) {
      installFetch(() => json({ code: 'ok', data: { status } }));
      expect(await runGrowthCardCheckin(base)).toEqual({
        kind: 'result',
        result: { outcome: 'inactive', until, message },
      });
    }
  });

  test('treats missing routes (404/405/501) as unavailable', async () => {
    for (const status of [404, 405, 501]) {
      installFetch(() => new Response('not found', { status }));
      expect(await runGrowthCardCheckin(base)).toEqual({ kind: 'unavailable' });
      expect(calls.map((c) => c.url)).toEqual([STATUS_URL]);
    }
  });

  test('status-only mode does not post a claim', async () => {
    installFetch(() => json({ code: 'ok', data: { status: 'CLAIMABLE' } }));
    expect(await runGrowthCardCheckin({ ...base, claim: false })).toEqual({
      kind: 'result',
      result: { outcome: 'done', until, message: '上游显示今日可签到' },
    });
    expect(calls.map((c) => c.url)).toEqual([STATUS_URL]);
  });

  test('surfaces auth failures and unexpected claim results', async () => {
    installFetch(() => json({ code: 'error', data: null }, 401));
    const error = await captureError(() => runGrowthCardCheckin(base));
    expect(error.code).toBe(QwenErrorCode.API_UNAUTHORIZED);

    installFetch((url) => {
      if (url === STATUS_URL) return json({ code: 'ok', data: { status: 'CLAIMABLE' } });
      return json({ code: 'ok', data: { result: 'LOTTERY_LOST' } });
    });
    expect(await runGrowthCardCheckin(base)).toEqual({
      kind: 'result',
      result: { outcome: 'failed', until, message: '签到返回未知状态：LOTTERY_LOST' },
    });
  });
});

describe('plugin auth.checkin', () => {
  test('returns inactive without a credential', async () => {
    const plugin = await createPlugin();
    const result = await plugin.auth.checkin(async () => undefined, { id: 'qwenwork' });
    expect(result.outcome).toBe('inactive');
    expect(result.until).toBeTruthy();
  });

  test('confirms auto-issued daily credits when the growth-card route is absent', async () => {
    const auth = freshAuth();
    installFetch((url) => {
      if (url === STATUS_URL) return new Response('404 page not found', { status: 404 });
      if (url.startsWith(WALLETS_URL)) {
        return json({
          code: 'ok',
          data: { active_wallets: { wallets: [{ balance: 100, valid_to: '2026-12-24 00:00:00' }] } },
        });
      }
      return undefined;
    });
    const plugin = await createPlugin({ now: testClock });
    const result = await plugin.auth.checkin(async () => auth, { id: 'qwenwork' });
    expect(result.outcome).toBe('done');
    expect(result.message).toContain('自动发放');
    expect(result.until).toBe('2026-12-23T16:00:00.000Z');
    const walletsCall = calls.find((c) => c.url.startsWith(WALLETS_URL));
    expect(walletsCall?.init.headers.Authorization).toBe(`Bearer ${auth.access}`);
  });

  test('returns inactive when no daily credits are present and no manual route exists', async () => {
    installFetch((url) => {
      if (url === STATUS_URL) return new Response('404 page not found', { status: 404 });
      if (url.startsWith(WALLETS_URL)) return json({ code: 'ok', data: { daily_credits: { total_balance: 0 } } });
      return undefined;
    });
    const plugin = await createPlugin({ now: testClock });
    const result = await plugin.auth.checkin(async () => freshAuth(), { id: 'qwenwork' });
    expect(result.outcome).toBe('inactive');
    expect(result.message).toContain('自动发放');
  });

  test('claims the growth-card reward when offered', async () => {
    installFetch((url) => {
      if (url === STATUS_URL) {
        return json({ code: 'ok', data: { status: 'CLAIMABLE', rewardCredits: 100, currentStreakDays: 6 } });
      }
      if (url === CLAIM_URL) return json({ code: 'ok', data: { result: 'CLAIMED', rewardCredits: 100 } });
      if (url.startsWith(WALLETS_URL)) return json({ code: 'ok', data: {} });
      return undefined;
    });
    const plugin = await createPlugin({ now: testClock });
    const result = await plugin.auth.checkin(async () => freshAuth(), { id: 'qwenwork' });
    expect(result.outcome).toBe('claimed');
    expect(result.credit).toBe(100);
    expect(result.streak).toBe(6);
  });

  test('renews T1 once on 401, persists the rotated credential and retries', async () => {
    const auth = freshAuth();
    const writes: any[] = [];
    let renewals = 0;
    installFetch((url) => {
      if (url === STATUS_URL) {
        const bearer = calls.findLast((c) => c.url === REFRESH_URL) ? 'Bearer at-checkin-2' : `Bearer ${auth.access}`;
        if (bearer === `Bearer ${auth.access}`) return json({ code: 'error' }, 401);
        return new Response('404 page not found', { status: 404 });
      }
      if (url === REFRESH_URL) {
        renewals += 1;
        return json({
          data: { device_token: 'at-checkin-2', refresh_token: 'rt-checkin-2', expires_in: 3600 },
        });
      }
      if (url.startsWith(WALLETS_URL)) {
        return json({
          code: 'ok',
          data: { active_wallets: { wallets: [{ balance: 100, valid_to: '2026-12-24 00:00:00' }] } },
        });
      }
      return undefined;
    });
    const plugin = await createPlugin(
      { now: testClock },
      { auth: { set: async (arg: any) => writes.push(arg) } },
    );
    const result = await plugin.auth.checkin(async () => auth, { id: 'qwenwork' });
    expect(renewals).toBe(1);
    expect(writes.length).toBe(1);
    expect(writes[0].body.access).toBe('at-checkin-2');
    expect(result.outcome).toBe('done');
  });

  test('renews T1 when only the wallet check returns 401 and the growth-card route is absent', async () => {
    const auth = freshAuth();
    const writes: any[] = [];
    let renewals = 0;
    let renewed = false;
    installFetch((url, init) => {
      if (url === STATUS_URL) return new Response('404 page not found', { status: 404 });
      if (url === REFRESH_URL) {
        renewals += 1;
        renewed = true;
        return json({
          data: { device_token: 'at-walletnew-2', refresh_token: 'rt-walletnew-2', expires_in: 3600 },
        });
      }
      if (url.startsWith(WALLETS_URL)) {
        const authHeader = String(new Headers(init.headers).get('authorization') ?? '');
        if (!renewed || authHeader === `Bearer ${auth.access}`) return json({ errorCode: 'INVALID_TOKEN' }, 401);
        return json({
          code: 'ok',
          data: { active_wallets: { wallets: [{ balance: 100, valid_to: '2026-12-24 00:00:00' }] } },
        });
      }
      return undefined;
    });
    const plugin = await createPlugin(
      { now: testClock },
      { auth: { set: async (arg: any) => writes.push(arg) } },
    );
    const result = await plugin.auth.checkin(async () => auth, { id: 'qwenwork' });
    expect(renewals).toBe(1);
    expect(writes.length).toBe(1);
    expect(result.outcome).toBe('done');
    expect(result.message).toContain('自动发放');
  });

  test('reports failed on upstream errors and expired sign-in on refresh rejection', async () => {
    installFetch((url) => {
      if (url === STATUS_URL) return json({ message: 'server busy' }, 500);
      return undefined;
    });
    const plugin = await createPlugin();
    const failed = await plugin.auth.checkin(async () => freshAuth(), { id: 'qwenwork' });
    expect(failed.outcome).toBe('failed');
    expect(failed.until).toBeTruthy();

    installFetch((url) => {
      if (url === STATUS_URL || url.startsWith(WALLETS_URL)) return json({ code: 'error' }, 401);
      if (url === REFRESH_URL) return json({ code: 'error' }, 401);
      return undefined;
    });
    const error = await captureError(() =>
      plugin.auth.checkin(async () => expiredAuth(), { id: 'qwenwork' }),
    );
    expect(error.signIn).toBe('expired');
  });
});
