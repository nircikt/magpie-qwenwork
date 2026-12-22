/**
 * Daily credit check-in support for QwenWork.
 *
 * The production gateway issues the daily credit bucket automatically at
 * 00:00 UTC+8 on a valid login, while the growth-card status/claim routes are
 * only deployed when a campaign is open. Checking in therefore confirms the
 * day's wallet grant and claims the growth-card reward when it is available.
 */

import { siteOf, type SiteId } from '../../shared/sites.js';
import { QwenError, QwenErrorCode, redactSecrets } from '../errors.js';
import { buildGrowthCardHeaders } from '../headers.js';
import { asFiniteNumber, isRecord, readResponseText } from '../http.js';

export const DAILY_CHECKIN_STATUS_PATH = '/sash/api/v1/me/daily-check-in/status';
export const DAILY_CHECKIN_CLAIM_PATH = '/sash/api/v1/me/daily-check-in/claim';

const SHANGHAI_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 24 * 3_600_000;
const ROUTE_ABSENT_STATUSES = new Set([404, 405, 501]);

export type CheckinOutcome =
  | 'claimed'
  | 'done'
  | 'ineligible'
  | 'inactive'
  | 'captcha'
  | 'action_required'
  | 'failed';

export interface CheckinResult {
  readonly outcome: CheckinOutcome;
  readonly credit?: number;
  readonly streak?: number;
  readonly message?: string;
  readonly until?: string;
}

export interface DailyCheckinStatus {
  readonly status: string;
  readonly rewardCredits: number | null;
  readonly currentStreakDays: number | null;
  readonly totalClaimDays: number | null;
  readonly nextClaimAt: number | null;
}

export interface DailyClaimResult {
  readonly result: string;
  readonly rewardCredits: number | null;
  readonly expiresAt: number | null;
}

export type GrowthCardOutcome =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'result'; readonly result: CheckinResult };

export interface GrowthCardFetchImpl {
  (endpoint: string, url: string, init: RequestInit): Promise<Response>;
}

/** Epoch milliseconds of the next 00:00 in UTC+8. */
export function nextShanghaiMidnight(nowMs: number): number {
  const shifted = nowMs + SHANGHAI_OFFSET_MS;
  return Math.floor(shifted / DAY_MS) * DAY_MS + DAY_MS - SHANGHAI_OFFSET_MS;
}

function parseEpochMillis(value: unknown): number | null {
  const numeric = asFiniteNumber(value);
  if (numeric !== null && numeric > 0) {
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }
  if (typeof value !== 'string' || value.trim() === '') return null;
  const text = value.trim();
  if (/^\d{10,13}$/.test(text)) {
    const parsed = Number(text);
    return text.length === 10 ? parsed * 1000 : parsed;
  }
  const iso = text.includes('T') || text.endsWith('Z') ? text : `${text.replace(' ', 'T')}+08:00`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Sum wallets that expire at the next UTC+8 midnight (today's daily bucket). */
export function dailyWalletCredits(payload: unknown, nowMs: number): number {
  if (!isRecord(payload)) return 0;
  const data = isRecord(payload.data)
    ? isRecord(payload.data.data)
      ? payload.data.data
      : payload.data
    : payload;
  const active = isRecord(data.active_wallets) ? data.active_wallets.wallets : data.wallets;
  const target = nextShanghaiMidnight(nowMs);
  let matched = 0;
  let sum = 0;
  if (Array.isArray(active)) {
    for (const row of active) {
      if (!isRecord(row)) continue;
      const expiry = parseEpochMillis(row.valid_to ?? row.validTo);
      if (expiry === null || Math.abs(expiry - target) > 60_000) continue;
      const balance = asFiniteNumber(row.balance);
      if (balance !== null && balance > 0) {
        matched += 1;
        sum += balance;
      }
    }
  }
  if (matched > 0) return sum;
  const daily = isRecord(data.daily_credits) ? data.daily_credits : null;
  const fallback = asFiniteNumber(daily?.total_balance ?? daily?.totalBalance);
  return fallback !== null && fallback > 0 ? fallback : 0;
}

export function parseDailyCheckinStatus(payload: unknown): DailyCheckinStatus {
  const data = isRecord(payload) && isRecord(payload.data) ? payload.data : {};
  return {
    status: typeof data.status === 'string' ? data.status.trim().toUpperCase() : '',
    rewardCredits: asFiniteNumber(data.rewardCredits ?? data.reward_credits),
    currentStreakDays: asFiniteNumber(data.currentStreakDays ?? data.current_streak_days),
    totalClaimDays: asFiniteNumber(data.totalClaimDays ?? data.total_claim_days),
    nextClaimAt: parseEpochMillis(data.nextClaimAt ?? data.next_claim_at),
  };
}

export function parseDailyClaim(payload: unknown): DailyClaimResult {
  const data = isRecord(payload) && isRecord(payload.data) ? payload.data : {};
  return {
    result: typeof data.result === 'string' ? data.result.trim().toUpperCase() : '',
    rewardCredits: asFiniteNumber(data.rewardCredits ?? data.reward_credits),
    expiresAt: parseEpochMillis(data.expiresAt ?? data.expires_at),
  };
}

async function growthCardRequest(options: {
  readonly siteId: SiteId;
  readonly endpoint: string;
  readonly pathname: string;
  readonly token: string;
  readonly fetchImpl: GrowthCardFetchImpl;
  readonly method: 'GET' | 'POST';
  readonly timeoutMs?: number;
}): Promise<unknown | undefined> {
  const { siteId, endpoint, pathname, token, fetchImpl, method, timeoutMs = 15_000 } = options;
  const site = siteOf(siteId);
  const ac = new AbortController();
  const timer = setTimeout(
    () => ac.abort(new DOMException(`${method} ${pathname} timeout after ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs,
  );
  try {
    const response = await fetchImpl(endpoint, `${endpoint}${pathname}`, {
      method,
      headers: buildGrowthCardHeaders(site, { token }),
      signal: ac.signal,
    });
    const text = await readResponseText(response, { signal: ac.signal });
    if (ROUTE_ABSENT_STATUSES.has(response.status)) return undefined;
    if (response.status === 401 || response.status === 403) {
      throw new QwenError(
        QwenErrorCode.API_UNAUTHORIZED,
        `请求 ${pathname} 鉴权失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
        { status: response.status, retryable: false },
      );
    }
    if (!response.ok) {
      throw new QwenError(
        QwenErrorCode.API_ERROR,
        `请求 ${pathname} 失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
        { status: response.status, retryable: response.status >= 500 || response.status === 429 },
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new QwenError(QwenErrorCode.SCHEMA_INVALID, `响应 ${pathname} 不是合法 JSON。`);
    }
    if (
      isRecord(payload) &&
      typeof payload.code === 'string' &&
      payload.code !== '' &&
      payload.code.toLowerCase() !== 'ok'
    ) {
      throw new QwenError(QwenErrorCode.API_ERROR, `请求 ${pathname} 返回错误码 ${payload.code}`);
    }
    return payload;
  } catch (error) {
    if (error instanceof QwenError) throw error;
    throw new QwenError(
      QwenErrorCode.API_ERROR,
      `请求 ${pathname} 失败（网络错误）：${redactSecrets(error)}`,
      { cause: error, retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Probe the growth-card campaign and claim today's reward when offered. */
export async function runGrowthCardCheckin(options: {
  readonly siteId: SiteId;
  readonly endpoint: string;
  readonly token: string;
  readonly fetchImpl: GrowthCardFetchImpl;
  readonly nowMs: number;
  readonly claim?: boolean;
}): Promise<GrowthCardOutcome> {
  const { siteId, endpoint, token, fetchImpl, nowMs, claim = true } = options;
  const statusPayload = await growthCardRequest({
    siteId,
    endpoint,
    pathname: DAILY_CHECKIN_STATUS_PATH,
    token,
    fetchImpl,
    method: 'GET',
  });
  if (statusPayload === undefined) return { kind: 'unavailable' };

  const status = parseDailyCheckinStatus(statusPayload);
  const until = new Date(
    status.nextClaimAt ?? nextShanghaiMidnight(nowMs),
  ).toISOString();
  const streak = status.currentStreakDays ?? undefined;

  switch (status.status) {
    case 'CLAIMABLE': {
      if (!claim) {
        return {
          kind: 'result',
          result: { outcome: 'done', until, message: '上游显示今日可签到' },
        };
      }
      const claimPayload = await growthCardRequest({
        siteId,
        endpoint,
        pathname: DAILY_CHECKIN_CLAIM_PATH,
        token,
        fetchImpl,
        method: 'POST',
      });
      if (claimPayload === undefined) return { kind: 'unavailable' };
      const parsed = parseDailyClaim(claimPayload);
      if (parsed.result === 'CLAIMED') {
        const credit = parsed.rewardCredits ?? status.rewardCredits ?? 0;
        return {
          kind: 'result',
          result: {
            outcome: 'claimed',
            credit,
            ...(streak !== undefined ? { streak } : {}),
            until,
            message: `签到成功，获得 ${credit} 积分`,
          },
        };
      }
      if (parsed.result === 'ALREADY_CLAIMED') {
        return { kind: 'result', result: { outcome: 'done', until, message: '今天已签到' } };
      }
      return {
        kind: 'result',
        result: {
          outcome: 'failed',
          until,
          message: `签到返回未知状态：${parsed.result || '空'}`,
        },
      };
    }
    case 'CLAIMED_TODAY': {
      const reward = status.rewardCredits;
      return {
        kind: 'result',
        result: {
          outcome: 'done',
          ...(streak !== undefined ? { streak } : {}),
          until,
          message: `今日已签到${reward !== null && reward > 0 ? `，获得 ${reward} 积分` : ''}`,
        },
      };
    }
    case 'DISABLED':
      return { kind: 'result', result: { outcome: 'inactive', until, message: '签到活动未开放' } };
    case 'NOT_STARTED':
      return { kind: 'result', result: { outcome: 'inactive', until, message: '签到活动未开始' } };
    case 'ENDED':
      return { kind: 'result', result: { outcome: 'inactive', until, message: '签到活动已结束' } };
    default:
      return {
        kind: 'result',
        result: {
          outcome: 'inactive',
          until,
          message: `签到活动状态：${status.status || '未知'}`,
        },
      };
  }
}
