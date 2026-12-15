# 千问办公 QwenWork

一个纯 provider 插件同时服务千问办公国内版（`qwenwork`）与国际版（`qwenwork-intl`）。

## 安装

```
magpie plugin add github:nircikt/magpie-qwenwork
magpie provider on qwenwork
magpie provider on qwenwork-intl
```

## 功能

- 登录：官方设备码（PKCE）、PAT、Access / Refresh Token 导入；凭据按 provider id 隔离。
- 转发：T1 → T2 MaaS 单飞 broker；401 精准失效重试一次；SSE 原样透传；错误码与脱敏统一。
- 目录与额度：动态模型目录、额度卡、令牌自动续期与会话头。
- 精简版不注册 `tool` 钩子，不向 Magpie 的 MCP 工具面添加 `qw_*` 工具。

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

## 注意

- 源仓库 `juyou1/magpie-qwenwork-connect` 的协议实现保留；本包在其上加入统一站点、修 imports、修 runtime 引用与 manifest 更名。
- 运行时尚未做真实账号登录验证；装机后应先只测登录与列模型。
