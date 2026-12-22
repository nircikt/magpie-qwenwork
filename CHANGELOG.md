# CHANGELOG

## 1.3.1 — 2026-12-23

**修复：每日签到核对钱包返回 401 时被兜底逻辑吞掉，未触发 T1 单飞续期。**

### 修复

- `index.ts`：`auth.checkin` 中钱包请求的鉴权失败不再转为 `failed`，改由上抛交给 `callWithRenewal` 续期后重试；续期被拒时同样上报 `signIn:'expired'`。
- `tests/checkin.test.ts`：新增“仅钱包 401 触发续期并重试”用例。

### 验证

- `bun test tests`：70 个测试、5 个文件全部通过（签到测试 17 个）。

## 1.3.0 — 2026-12-23

**新增每日签到：`auth.checkin` 钩子接入 magpie 每日签到调度，核对服务端自动发放的当日积分，并在成长卡活动开放时自动领取。**

### 新增

- `src/protocol/account/checkin.ts`：成长卡 `/sash/api/v1/me/daily-check-in/status|claim` 探测与领取（状态 `CLAIMABLE/CLAIMED_TODAY/DISABLED/NOT_STARTED/ENDED`、结果 `CLAIMED/ALREADY_CLAIMED`），404/405/501 视为活动未部署；按 UTC+8 次日 0 点过滤 `active_wallets.wallets[].valid_to` 汇总当日积分。
- `src/protocol/headers.ts`：新增 `buildGrowthCardHeaders`，签到请求使用成长卡客户端标识。
- `src/protocol/account/account-api.ts`：导出 `adapterGet` 并新增 `fetchWalletsPayload`。
- `index.ts`：新增 `auth.checkin(getAuth)`，复用 `callWithRenewal` 单飞续期与持久化；映射宿主 7 种 outcome，返回 `credit`/`streak`/`until`（UTC+8 次日 0 点）；鉴权失败抛出 `signIn:'expired'`。
- `tests/checkin.test.ts`：新增签到单测（钱包日切汇总、成长卡状态/领取、404 自动发放回退、401 续期与 outcome 映射）。
- `README.md`：补充每日签到说明与开启方式。

### 验证

- `bun test tests`：69 个测试、5 个文件全部通过（含新增 16 个签到测试）。

## 1.2.0 — 2026-12-23

**强化登录态续期与运行期稳定性：单飞刷新、自适应续期提前量、刷新令牌过期前置校验、额度/模型目录缓存与就地续期持久化。**

### 新增与改进

- `src/protocol/auth/refresh-coordinator.ts`：新增刷新协调器。同一 refresh token 的并发续期合并为一次网络请求；短时间内成功结果可回放给拿到旧快照的调用方，避免 refresh token 单次使用时并发换新导致登录态失效。
- `src/protocol/auth/credentials.ts`：新增 `computeRefreshSkewMs`，按 JWT 有效期 30% 计算续期提前量（60s–48h）；`isTokenExpired` 同时检查 refresh token 过期时间，过期后不再发起无效刷新并直接标记 `signIn:'expired'`。
- `src/protocol/transport.ts`：统一传输层，`options.proxy:'direct'` 时直连。POST 遇网络/代理错误自动回退直连；GET 重置与 T2 重试也走同一回退逻辑。
- `src/protocol/catalog/catalog-cache.ts`：模型目录 TTL 缓存（默认 10 分钟）+ stale-while-revalidate 后台刷新，失效时回退到内置 provider models。
- `src/protocol/account/usage-cache.ts`：额度响应 60s 缓存并合并并发请求；非鉴权失败短缓存 5s，鉴权失败不缓存。
- `index.ts`：`auth.refresh` 走单飞刷新并返回 `refreshTokenExpiresAt`；`auth.loader`、`auth.usage`、`provider.models` 就地续期并持久化 `client.auth.set`；续期结果立即对当前请求可见；`gatewayOrigin` 持久化到认证记录；`auth.methods` 导入 token 时若 T1 已过期自动续期后再校验。
- 新增 provider options：`now`、`refreshReplayMs`、`usageCacheMs`、`catalogTtlMs`。
- `src/protocol/sse.ts`、`src/protocol/drivers/*`、`src/protocol/tools/web-search.ts`：删除未使用的旧协议实现。
- `tests/features.test.ts`：新增 38 个用例覆盖刷新协调器、续期提前量、传输层回退、缓存、`auth.refresh`、`auth.usage`、`provider.models` 与身份切换。

### 验证

- `bun test tests`：53 pass / 0 fail（4 个测试文件）。

## 1.1.1 — 2026-12-23

**修复：T1 续期链路把 3 参 transport 当 2 参 `fetch` 调用，导致刷新、设备码轮询、PAT 交换全部抛 `Invalid URL`，登录态到期后无法自动续期。**

### 修复

- `index.ts`：新增 `asWebFetch(fetchImpl)` 适配层，将 2 参 `(url, init)` 调用转成 `(endpoint, url, init)`；refresh hook、`renewT1`、设备码轮询、PAT 交换与 `identities.ts` 统一走该适配。
- `index.ts`：refresh hook 返回值补充 `refreshTokenExpiresAt`，使 refresh token 过期时间随续期一起持久化。
- `index.ts`：loader 推理转发改经 `fetchImpl(session.baseUrl, url, init)`，`options.proxy` 对聊天请求生效。
- `lib.ts`：`MagpieAuth` 增加 `refreshTokenExpiresAt`，`authToCredential` / `credentialToAuthFields` 透传该字段。
- `src/protocol/auth/identities.ts`：`fetchImpl` 签名改为 3 参并传入 endpoint。

### 验证

- 新增 `tests/refresh.test.ts`（6 个用例：refresh hook 请求形状与头、`proxy:'direct'`、网络错误不再出现 `Invalid URL` 且不误标 `signIn`、401 标记 `signIn:'expired'`、导入 token 过期续期、loader 内 T1 续期并 `auth.set` 持久化后 T2 请求使用新 Bearer）。
- `bun test tests`：16 pass / 0 fail（3 个测试文件）。

## 1.1.0 — 2026-12-16

**精简：移除 MCP 工具面（宿主经 `/mcp/magpie/tools` 暴露的 `tool` 钩子），插件收敛为纯 provider。**

### 移除

- `tool` 钩子与全部 4 个工具：`qw_diag`、`qw_selftest`、`qw_redteam`、`qw_config`。
- 工具专属模块 `src/tools.ts`、工具专属测试 `tests/tools.test.ts`。
- 仅服务工具开关的 `redteam` provider option。
- `_internal.createTools` 及文档中的红队自检口径。

### 保留

- `qwenwork` / `qwenwork-intl` 两个 provider 工厂、设备码、PAT、Access/Refresh Token 导入、T1→T2 MaaS 转发、动态模型目录、额度卡片与会话头。

### 验证

- `tests/entry.test.ts` 增加 `tool` 钩子不得复活的回归闸。
- 离线单测与 magpie 装机核验在发布流程中执行。
