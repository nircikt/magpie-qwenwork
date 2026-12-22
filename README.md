# 千问办公 QwenWork

一个纯 provider 插件同时服务千问办公国内版（`qwenwork`）与国际版（`qwenwork-intl`）。

## 安装

```
magpie plugin add github:nircikt/magpie-qwenwork
magpie provider on qwenwork
magpie provider on qwenwork-intl
```

## 功能

- 登录：官方设备码（PKCE）、PAT、Access / Refresh Token 导入；凭据按 provider id 隔离，`gatewayOrigin` 随登录记录持久化。
- 转发：T1 → T2 MaaS 单飞 broker；401 精准失效重试一次；SSE 原样透传；错误码与脱敏统一。
- 自动续期：单飞刷新（并发续期合并为一次请求，成功结果在 `refreshReplayMs` 内可回放，适配 refresh token 单次使用）；按 JWT 有效期 30% 自适应提前续期（60s–48h）；refresh token 过期时前置拒绝并标记 `signIn:'expired'`；`loader`、`usage`、`models` 就地续期并通过 `client.auth.set` 持久化。
- 模型目录：拉取线上模型目录并缓存（`catalogTtlMs`，默认 10 分钟），过期后先返回旧目录并在后台刷新；跳过仅支持 Gemini 协议的条目；接口失败时回退内置模型列表。
- 额度：额度卡响应缓存（`usageCacheMs`，默认 60 秒）并合并并发请求；非鉴权失败短缓存 5 秒，鉴权失败不缓存。
- 每日签到：`auth.checkin` 接入宿主每日签到调度；核对 UTC+8 当日自动发放的积分钱包，并在成长卡签到活动开放时自动领取；结果按 `claimed/done/inactive/failed` 与 `until` 返回宿主。
- 传输：`options.proxy` 控制代理模式；`'direct'` 时直连，POST 遇网络/代理错误自动回退直连，GET 重置同样回退。
- 会话头：`chat.headers` 为对话附加 `x-session-id`，用于提示缓存亲和。
- 精简版不注册 `tool` 钩子，不向 Magpie 的 MCP 工具面添加 `qw_*` 工具。
- 插件 options：`proxy`、`now`、`refreshReplayMs`、`usageCacheMs`、`catalogTtlMs`。

## 每日签到

在 magpie 设置中打开 `qwenwork` 的每日签到开关（对应 `settings.json` 中 `pluginCheckins.qwenwork = true`），宿主会按北京时间每日调用 `auth.checkin`：

- 当日免费积分由服务端在 00:00（UTC+8）按有效登录态自动发放到 `daily_credits` 钱包；插件核对当日到账情况，返回 `done` 或 `inactive` 并附带下次核对时间 `until`。
- 若成长卡签到活动开放，插件会探测状态并在 `CLAIMABLE` 时自动领取，返回 `claimed`（含 `credit`/`streak`）；活动未开放、未开始或已结束时返回 `inactive`。
- 签到过程中的 token 续期复用单飞刷新并写回宿主登录态；鉴权失效时上报 `signIn:'expired'`。

## 验证

```
magpie-bun.exe test tests
magpie plugin list --json
magpie tools
magpie provider test qwenwork
magpie provider test qwenwork-intl
```

入口形状：

```
exports=QwenWorkAuthPlugin,QwenWorkIntlAuthPlugin,_internal
```
