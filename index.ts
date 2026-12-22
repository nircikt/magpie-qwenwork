/**
 * magpie / OpenCode provider plugin for QwenWork (千问办公): 国内版 + 国际版.
 *
 * Two providers are exported:
 *   - QwenWorkAuthPlugin     → `qwenwork`      (国内版, gateway.qwenwork.cn)
 *   - QwenWorkIntlAuthPlugin → `qwenwork-intl` (国际版, gateway.qwenwork.ai)
 *
 * Auth: official OAuth device flow (PKCE) or PAT exchange → T1 device token,
 * with single-flight renewal and persistent credential rotation.
 * Requests: T1 → per-session T2 MaaS Bearer via MaasSessionBroker, then SSE
 * passthrough to the MaaS gateway. Daily check-in confirms the automatically
 * issued daily credit bucket and claims the growth-card reward when offered.
 *
 * Only the two plugin functions are exported from this entry — magpie treats
 * every exported function as a plugin. Pure helpers live in ./lib.ts.
 */

import {
  buildAuthUrl,
  createPkce,
  credentialFromPollPayload,
  pollDeviceToken,
} from './src/protocol/auth/device-flow.js';
import {
  computeRefreshSkewMs,
  deriveIdentityScopeKey,
  isTokenExpired,
  normalizeCredential,
  type StoredCredential,
} from './src/protocol/auth/credentials.js';
import { exchangePersonalAccessToken } from './src/protocol/auth/pat-exchange.js';
import { refreshDeviceToken, type ParsedRefreshResponse } from './src/protocol/auth/token-refresh.js';
import {
  RefreshCoordinator,
  isRefreshTokenExpired,
  refreshLockKey,
} from './src/protocol/auth/refresh-coordinator.js';
import { MaasSessionBroker, normalizeDesktopSessionUuid } from './src/protocol/maas/session-broker.js';
import { fetchChatModesV2 } from './src/protocol/catalog/chat-modes-v2.js';
import { CatalogCache } from './src/protocol/catalog/catalog-cache.js';
import { fetchAccountOverview, fetchWalletsPayload, type AccountOverview } from './src/protocol/account/account-api.js';
import { UsageCache } from './src/protocol/account/usage-cache.js';
import {
  dailyWalletCredits,
  nextShanghaiMidnight,
  runGrowthCardCheckin,
  type CheckinResult,
} from './src/protocol/account/checkin.js';
import { buildMaasRequestHeaders } from './src/protocol/headers.js';
import { QwenError, QwenErrorCode, redactSecrets } from './src/protocol/errors.js';
import { asWebFetch, makeFetch } from './src/protocol/transport.js';
import { siteOf, type SiteId } from './src/shared/sites.js';
import {
  authToCredential,
  buildTargetUrl,
  credentialToAuthFields,
  FALLBACK_MODELS,
  mapCatalog,
  overviewToUsage,
  safeGatewayOrigin,
  type MagpieAuth,
} from './lib.js';

const ICON =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzNiIgaGVpZ2h0PSIzNiIgdmlld0JveD0iMCAwIDM2IDM2IiBmaWxsPSJub25lIj4NCiAgPGRlZnM+DQogICAgPGxpbmVhckdyYWRpZW50IGlkPSJxdy1yaW5nLWdyYWQiIHgxPSI3IiB5MT0iNiIgeDI9IjI5IiB5Mj0iMzAiIGdyYWRpZW50VW5pdHM9InVzZXJTcGFjZU9uVXNlIj4NCiAgICAgIDxzdG9wIG9mZnNldD0iMCUiIHN0b3AtY29sb3I9IiM0RjZFRjciIC8+DQogICAgICA8c3RvcCBvZmZzZXQ9IjEwMCUiIHN0b3AtY29sb3I9IiM3QjUyRUMiIC8+DQogICAgPC9saW5lYXJHcmFkaWVudD4NCiAgICA8bWFzayBpZD0icXctY3V0b3V0Ij4NCiAgICAgIDxyZWN0IHdpZHRoPSIzNiIgaGVpZ2h0PSIzNiIgZmlsbD0iI0ZGRkZGRiIgLz4NCiAgICAgIDxjaXJjbGUgY3g9IjE3LjUiIGN5PSIxNy41IiByPSI1LjUiIGZpbGw9IiMwMDAwMDAiIC8+DQogICAgPC9tYXNrPg0KICA8L2RlZnM+DQogIDxjaXJjbGUgY3g9IjE3LjUiIGN5PSIxNy41IiByPSIxMC41IiBmaWxsPSJ1cmwoI3F3LXJpbmctZ3JhZCkiIG1hc2s9InVybCgjcXctY3V0b3V0KSIgLz4NCiAgPHBhdGggZD0iTTIyLjIgMjIuMkwyNy44IDI3LjgiIHN0cm9rZT0iIzdCNTJFQyIgc3Ryb2tlLXdpZHRoPSIzLjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgLz4NCiAgPGNpcmNsZSBjeD0iMjYuNSIgY3k9IjkuNSIgcj0iMi4yIiBmaWxsPSIjNEY2RUY3IiAvPg0KPC9zdmc+DQo=';

const RECENT_REFRESH_WINDOW_MS = 10 * 60_000;

function expiredError(message: string): Error {
  return Object.assign(new Error(message), { signIn: 'expired' });
}

function isAuthFailure(error: unknown): boolean {
  return (
    error instanceof QwenError &&
    (error.code === QwenErrorCode.API_UNAUTHORIZED || error.code === QwenErrorCode.REFRESH_REJECTED)
  );
}

function createSitePlugin(siteId: SiteId) {
  const site = siteOf(siteId);
  const providerId = site.provider;

  return async (input: any, options?: any) => {
    const client = input?.client;
    const fetchImpl = makeFetch(options);
    const webFetch = asWebFetch(fetchImpl);
    const now: () => number = typeof options?.now === 'function' ? options.now : Date.now;
    const refreshCoordinator = new RefreshCoordinator<ParsedRefreshResponse>({
      replayMs: typeof options?.refreshReplayMs === 'number' ? options.refreshReplayMs : 60_000,
      now,
    });
    const usageCache = new UsageCache<AccountOverview>({
      ttlMs: typeof options?.usageCacheMs === 'number' ? options.usageCacheMs : 60_000,
      now,
    });
    const catalogCache = new CatalogCache<Record<string, unknown>>({
      ttlMs: typeof options?.catalogTtlMs === 'number' ? options.catalogTtlMs : 600_000,
      now,
    });
    // Result of the most recent renewal, kept so the static auth snapshot held
    // by the host (or a running request) sees the rotated tokens immediately.
    let recentRefresh:
      | { previousRefreshToken: string; next: StoredCredential; at: number }
      | undefined;

    /** Current account credential, or undefined when signed out. */
    const currentCredential = async (getAuth: () => Promise<MagpieAuth | undefined>) => {
      const auth = await getAuth();
      let cred = authToCredential(auth, siteId);
      if (
        cred !== undefined &&
        recentRefresh !== undefined &&
        now() - recentRefresh.at < RECENT_REFRESH_WINDOW_MS &&
        (cred.refreshToken === recentRefresh.previousRefreshToken ||
          cred.refreshToken === recentRefresh.next.refreshToken)
      ) {
        cred = recentRefresh.next;
      }
      return { auth, cred };
    };

    const mergeRefreshed = (
      cred: StoredCredential,
      parsed: ParsedRefreshResponse,
    ): StoredCredential => ({
      ...cred,
      token: parsed.token,
      refreshToken: parsed.refreshToken ?? cred.refreshToken,
      expiresAt: parsed.expiresAt,
      refreshTokenExpiresAt: parsed.refreshTokenExpiresAt ?? cred.refreshTokenExpiresAt,
    });

    const persistAuth = async (auth: MagpieAuth | undefined, next: StoredCredential) => {
      if (auth === undefined) return;
      try {
        await client?.auth?.set({
          path: { id: providerId },
          body: { ...auth, ...credentialToAuthFields(next) },
        });
      } catch {
        /* persistence is best-effort; the refreshed token still serves this request */
      }
    };

    /**
     * Refresh the T1 device token at most once per refresh-token value across
     * all concurrent callers. Refresh tokens are single-use, so two racing
     * renewals with the same token would log the account out.
     */
    const refreshSingleFlight = async (cred: StoredCredential): Promise<ParsedRefreshResponse> => {
      const key = refreshLockKey(cred);
      if (key === undefined) {
        throw new QwenError(QwenErrorCode.REFRESH_REJECTED, '缺少 Refresh Token，请重新登录。');
      }
      if (isRefreshTokenExpired(cred, now())) {
        throw new QwenError(QwenErrorCode.REFRESH_REJECTED, 'Refresh Token 已过期，请重新登录。');
      }
      return refreshCoordinator.run(key, () =>
        refreshDeviceToken({
          siteId,
          endpoint: safeGatewayOrigin(cred, siteId),
          credential: cred,
          fetchImpl: webFetch,
          now: now(),
        }),
      );
    };

    /** Refresh T1 and persist the merged record into the current account scope. */
    const renewT1 = async (
      auth: MagpieAuth | undefined,
      cred: StoredCredential,
    ): Promise<StoredCredential> => {
      const parsed = await refreshSingleFlight(cred);
      const next = mergeRefreshed(cred, parsed);
      recentRefresh = { previousRefreshToken: cred.refreshToken, next, at: now() };
      await persistAuth(auth, next);
      return next;
    };

    /**
     * Run an authenticated call with proactive renewal when the T1 is near
     * expiry, plus one reactive renewal when the gateway rejects it.
     */
    const callWithRenewal = async <T>(
      auth: MagpieAuth | undefined,
      cred: StoredCredential,
      call: (current: StoredCredential) => Promise<T>,
    ): Promise<T> => {
      let current = cred;
      if (
        auth !== undefined &&
        cred.refreshToken !== '' &&
        isTokenExpired(cred, computeRefreshSkewMs(cred), now())
      ) {
        current = await renewT1(auth, cred);
      }
      try {
        return await call(current);
      } catch (error) {
        if (
          isAuthFailure(error) &&
          auth !== undefined &&
          current.refreshToken !== '' &&
          current.token === cred.token
        ) {
          const renewed = await renewT1(auth, current);
          return call(renewed);
        }
        throw error;
      }
    };

    const accountKey = (cred: StoredCredential): string =>
      [
        deriveIdentityScopeKey(cred, safeGatewayOrigin(cred, siteId)),
        cred.loginDeviceId,
        cred.user.email ?? cred.user.username ?? cred.user.id ?? '',
      ].join('|');

    const refreshCatalog = (
      auth: MagpieAuth | undefined,
      cred: StoredCredential,
      key: string,
    ): Promise<Record<string, unknown>> =>
      catalogCache.singleflight(key, async () => {
        const mapped = await callWithRenewal(auth, cred, async (current) => {
          const snapshot = await fetchChatModesV2({
            siteId,
            endpoint: safeGatewayOrigin(current, siteId),
            token: current.token,
            fetchImpl,
          });
          const result = mapCatalog(snapshot);
          if (result === undefined) {
            throw new QwenError(QwenErrorCode.CATALOG_SCHEMA_INVALID, '模型目录为空。');
          }
          return result;
        });
        catalogCache.set(key, mapped);
        return mapped;
      });

    return {
      // ---- provider & pre-login models ------------------------------------
      config: async (cfg: any) => {
        cfg.provider ??= {};
        cfg.provider[providerId] ??= {
          name: site.label,
          npm: '@ai-sdk/openai-compatible',
          api: site.gateway,
          models: { ...FALLBACK_MODELS },
        };
      },

      // ---- login -----------------------------------------------------------
      auth: {
        provider: providerId,
        icon: ICON,
        refreshLead: 5 * 60 * 1000,
        methods: [
          {
            type: 'oauth',
            label: `Sign in with QwenWork (${siteId === 'cn' ? '国内版' : '国际版'})`,
            async authorize(_inputs: unknown, opts?: { signal?: AbortSignal }) {
              // magpie's plugin host may block writes outside its own dirs, so
              // the device id is generated per login and persisted in the auth
              // record (loginDeviceId) instead of ~/.dsh/qwenwork-machine-id.
              const machineId = crypto.randomUUID();
              const { verifier, challenge } = createPkce();
              const nonce = crypto.randomUUID();
              const url = buildAuthUrl({ siteId, challenge, nonce, machineId });
              return {
                url,
                instructions:
                  '在打开的页面中登录并授权此设备；完成后此处会自动继续。',
                method: 'auto',
                async callback() {
                  const payload = await pollDeviceToken({
                    siteId,
                    nonce,
                    verifier,
                    fetchImpl: webFetch,
                    signal: opts?.signal,
                  });
                  const cred = credentialFromPollPayload(payload, { siteId, machineId });
                  return {
                    type: 'success',
                    ...credentialToAuthFields(cred),
                    gatewayOrigin: site.gateway,
                  };
                },
              };
            },
          },
          {
            type: 'api',
            label: 'Personal Access Token (PAT)',
            prompts: [
              {
                type: 'password',
                key: 'pat',
                message: 'QwenWork Personal Access Token',
                placeholder: '在千问办公客户端「设置 → 个人访问令牌」创建',
              },
            ],
            async authorize(inputs: any, opts?: { signal?: AbortSignal }) {
              const pat = typeof inputs?.pat === 'string' ? inputs.pat.trim() : '';
              if (pat === '') return { type: 'failed', error: 'PAT 不能为空' };
              try {
                const cred = await exchangePersonalAccessToken({
                  siteId,
                  personalToken: pat,
                  machineId: crypto.randomUUID(),
                  fetchImpl: webFetch,
                  signal: opts?.signal,
                });
                return {
                  type: 'success',
                  ...credentialToAuthFields(cred),
                  gatewayOrigin: site.gateway,
                };
              } catch (error) {
                return { type: 'failed', error: redactSecrets(error, 400) };
              }
            },
          },
          {
            type: 'api',
            label: '导入 Access / Refresh Token',
            prompts: [
              {
                type: 'password',
                key: 'access',
                message: 'Access Token (T1)',
                placeholder: 'eyJ…（从客户端或已有登录态导出）',
              },
              {
                type: 'password',
                key: 'refresh',
                message: 'Refresh Token（可选，用于自动续期）',
                placeholder: '留空则跳过',
              },
            ],
            async authorize(inputs: any, opts?: { signal?: AbortSignal }) {
              const access = typeof inputs?.access === 'string' ? inputs.access.trim() : '';
              const refresh = typeof inputs?.refresh === 'string' ? inputs.refresh.trim() : '';
              if (access === '') return { type: 'failed', error: 'Access Token 不能为空' };
              let cred: StoredCredential;
              try {
                cred = normalizeCredential(
                  { token: access, refreshToken: refresh, loginMethod: 'device-flow' },
                  siteId,
                );
              } catch (error) {
                return { type: 'failed', error: redactSecrets(error, 300) };
              }
              // Expired access token: renew immediately when a refresh token is given.
              if (isTokenExpired(cred, computeRefreshSkewMs(cred), now())) {
                if (cred.refreshToken === '') {
                  return { type: 'failed', error: 'Access Token 已过期，且未提供 Refresh Token' };
                }
                try {
                  const parsed = await refreshSingleFlight(cred);
                  cred = mergeRefreshed(cred, parsed);
                } catch (error) {
                  return {
                    type: 'failed',
                    error: `Refresh Token 续期失败：${redactSecrets(error, 200)}`,
                  };
                }
              }
              // Live verification against the official gateway; also fills identity.
              try {
                const ov = await fetchAccountOverview({
                  siteId,
                  endpoint: safeGatewayOrigin(cred, siteId),
                  token: cred.token,
                  fetchImpl,
                  signal: opts?.signal,
                });
                cred = normalizeCredential(
                  {
                    token: cred.token,
                    refreshToken: cred.refreshToken,
                    expiresAt: cred.expiresAt,
                    refreshTokenExpiresAt: cred.refreshTokenExpiresAt,
                    loginDeviceId: cred.loginDeviceId,
                    loginMethod: cred.loginMethod,
                    user: {
                      id: ov.user.id ?? cred.user.id,
                      name: ov.user.name ?? cred.user.name,
                      username: ov.user.username ?? cred.user.username,
                      email: ov.user.email ?? cred.user.email,
                      organizationId: ov.user.organizationId ?? cred.user.organizationId,
                      teamId: ov.user.teamId ?? cred.user.teamId,
                    },
                  },
                  siteId,
                );
              } catch (error) {
                return {
                  type: 'failed',
                  error: `Token 校验失败（无效或已过期）：${redactSecrets(error, 200)}`,
                };
              }
              return {
                type: 'success',
                ...credentialToAuthFields(cred),
                gatewayOrigin: safeGatewayOrigin(cred, siteId),
              };
            },
          },
        ],

        // ---- per-request transport -----------------------------------------
        async loader(getAuth: () => Promise<MagpieAuth | undefined>) {
          let live = await currentCredential(getAuth);
          if (live.cred === undefined) return {};

          // Renew before minting a T2 session so the session never binds to a
          // T1 that is about to expire mid-flight.
          if (
            live.cred.refreshToken !== '' &&
            isTokenExpired(live.cred, computeRefreshSkewMs(live.cred), now())
          ) {
            try {
              const next = await renewT1(live.auth, live.cred);
              live = { auth: live.auth, cred: next };
            } catch (error) {
              if (isAuthFailure(error)) throw expiredError(redactSecrets(error, 300));
            }
          }
          const cred = live.cred;

          // Account-scoped broker: never share T2 state across accounts.
          const broker = new MaasSessionBroker({
            siteId,
            getHostToken: async () => {
              const current = await currentCredential(getAuth);
              if (current.cred === undefined) throw expiredError('QwenWork 登录已失效');
              const endpoint = safeGatewayOrigin(current.cred, siteId);
              return {
                token: current.cred.token,
                endpoint,
                identityScopeKey: deriveIdentityScopeKey(current.cred, endpoint),
              };
            },
            fetchImpl,
          });

          // Discover the MaaS base URL up front; fall back to the gateway and
          // let fetch() rewrite origins once a session is minted.
          let baseURL = safeGatewayOrigin(cred, siteId);
          try {
            const session = await broker.acquire({});
            baseURL = session.baseUrl;
          } catch {
            /* lazy mint inside fetch */
          }

          return {
            baseURL,
            async fetch(requestUrl: string, init?: RequestInit) {
              const headers = new Headers(init?.headers);
              const sessionId =
                headers.get('x-session-id') ??
                normalizeDesktopSessionUuid('magpie-default-session')!;

              let current = await currentCredential(getAuth);
              if (current.cred === undefined) throw expiredError('QwenWork 登录已失效');
              // The host's refresh hook normally handles this; keep an
              // in-fetch expiry check as well for long-lived loaders.
              if (
                current.cred.refreshToken !== '' &&
                isTokenExpired(current.cred, computeRefreshSkewMs(current.cred), now())
              ) {
                try {
                  const next = await renewT1(current.auth, current.cred);
                  current = { auth: current.auth, cred: next };
                } catch (error) {
                  if (isAuthFailure(error)) throw expiredError(redactSecrets(error, 300));
                }
              }

              let usedCredentialId: string | undefined;
              const doFetch = async (rejectedCredentialId?: string) => {
                const session = await broker.acquire({ sessionId, rejectedCredentialId });
                usedCredentialId = session.credentialId;
                const url = buildTargetUrl(session.baseUrl, requestUrl);
                const maasHeaders = buildMaasRequestHeaders({
                  token: session.accessToken,
                  sessionId: session.sessionId,
                });
                for (const [key, value] of Object.entries(maasHeaders)) headers.set(key, value);
                return fetchImpl(session.baseUrl, url, { ...init, headers });
              };

              const response = await doFetch();
              if (response.status !== 401) return response;
              // T2 rejected: invalidate precisely and retry once with a fresh mint.
              await response.body?.cancel().catch(() => undefined);
              return doFetch(usedCredentialId);
            },
          };
        },

        // ---- T1 renewal (magpie refresh hook) -------------------------------
        async refresh(auth: MagpieAuth) {
          const cred = authToCredential(auth, siteId);
          if (cred === undefined || cred.refreshToken === '') return undefined;
          try {
            const parsed = await refreshSingleFlight(cred);
            const next = mergeRefreshed(cred, parsed);
            recentRefresh = { previousRefreshToken: cred.refreshToken, next, at: now() };
            const expiresMs = parsed.expiresAt !== null ? Date.parse(parsed.expiresAt) : NaN;
            const refreshExpiresMs =
              parsed.refreshTokenExpiresAt !== null ? Date.parse(parsed.refreshTokenExpiresAt) : NaN;
            return {
              access: parsed.token,
              refresh: parsed.refreshToken ?? cred.refreshToken,
              ...(Number.isFinite(expiresMs) ? { expires: expiresMs } : {}),
              ...(Number.isFinite(refreshExpiresMs) ? { refreshTokenExpiresAt: refreshExpiresMs } : {}),
            };
          } catch (error) {
            if (isAuthFailure(error)) throw expiredError(redactSecrets(error, 300));
            throw error;
          }
        },

        // ---- quota / plan ----------------------------------------------------
        async usage(getAuth: () => Promise<MagpieAuth | undefined>) {
          const { auth, cred } = await currentCredential(getAuth);
          if (cred === undefined) return { windows: [] };
          try {
            const key = accountKey(cred);
            const overview = await usageCache.get(
              key,
              () =>
                callWithRenewal(auth, cred, (current) =>
                  fetchAccountOverview({
                    siteId,
                    endpoint: safeGatewayOrigin(current, siteId),
                    token: current.token,
                    fetchImpl,
                  }),
                ),
              { shouldCacheError: (error) => !isAuthFailure(error) },
            );
            return overviewToUsage(overview);
          } catch (error) {
            if (isAuthFailure(error)) {
              return { error: redactSecrets(error, 300), signIn: 'expired', windows: [] };
            }
            return { error: redactSecrets(error, 300), windows: [] };
          }
        },

        // ---- daily credit check-in ------------------------------------------
        async checkin(getAuth: () => Promise<MagpieAuth | undefined>): Promise<CheckinResult> {
          const { auth, cred } = await currentCredential(getAuth);
          const until = new Date(nextShanghaiMidnight(now())).toISOString();
          if (cred === undefined) {
            return { outcome: 'inactive', until, message: '未登录，无法核对今日积分或签到' };
          }
          try {
            return await callWithRenewal(auth, cred, async (current) => {
              const endpoint = safeGatewayOrigin(current, siteId);
              const [wallets, growth] = await Promise.all([
                fetchWalletsPayload({
                  siteId,
                  endpoint,
                  token: current.token,
                  fetchImpl,
                }).then(
                  (payload) => ({ ok: true as const, credits: dailyWalletCredits(payload, now()) }),
                  (error: unknown) => {
                    if (isAuthFailure(error)) throw error;
                    return { ok: false as const, error };
                  },
                ),
                runGrowthCardCheckin({
                  siteId,
                  endpoint,
                  token: current.token,
                  fetchImpl,
                  nowMs: now(),
                }),
              ]);
              if (growth.kind === 'result') return growth.result;
              if (!wallets.ok) {
                return {
                  outcome: 'failed',
                  until,
                  message: `核对今日积分失败：${redactSecrets(wallets.error, 200)}`,
                };
              }
              if (wallets.credits > 0) {
                return {
                  outcome: 'done',
                  until,
                  message: `今日积分已自动发放（当日钱包 ${wallets.credits}），无需手动签到`,
                };
              }
              return {
                outcome: 'inactive',
                until,
                message: '上游未开放手动签到接口；今日积分由服务端 00:00 自动发放，当前未到账或已用尽',
              };
            });
          } catch (error) {
            if (isAuthFailure(error)) throw expiredError(redactSecrets(error, 300));
            return { outcome: 'failed', until, message: redactSecrets(error, 300) };
          }
        },
      },

      // ---- live model catalog ------------------------------------------------
      provider: {
        id: providerId,
        async models(provider: any, ctx?: { auth?: MagpieAuth }) {
          const auth = ctx?.auth;
          const cred = authToCredential(auth, siteId);
          if (cred === undefined) return provider.models;
          const key = accountKey(cred);
          const cached = catalogCache.get(key);
          if (cached !== undefined) {
            if (catalogCache.isFresh(key)) return cached.value;
            // Stale-while-revalidate: serve the last good catalog and refresh
            // in the background (coalesced with any other caller).
            void refreshCatalog(auth, cred, key).catch((error) => {
              if (isAuthFailure(error)) catalogCache.delete(key);
            });
            return cached.value;
          }
          try {
            return await refreshCatalog(auth, cred, key);
          } catch (error) {
            if (isAuthFailure(error)) throw expiredError(redactSecrets(error, 300));
            return provider.models;
          }
        },
      },

      // ---- per-conversation session header (prompt cache affinity) ----------
      'chat.headers': async (chatInput: any, output: any) => {
        if (chatInput?.model?.providerID !== providerId) return;
        const uuid = normalizeDesktopSessionUuid(
          typeof chatInput?.sessionID === 'string' ? chatInput.sessionID : undefined,
        );
        if (uuid !== undefined) output.headers['x-session-id'] = uuid;
      },
    };
  };
}

export const QwenWorkAuthPlugin = createSitePlugin('cn');
export const QwenWorkIntlAuthPlugin = createSitePlugin('intl');

export const _internal = {
  createSitePlugin,
  sites: { cn: siteOf('cn'), intl: siteOf('intl') },
};
