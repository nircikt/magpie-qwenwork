# CHANGELOG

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
