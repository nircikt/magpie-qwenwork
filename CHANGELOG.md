# CHANGELOG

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
