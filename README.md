# 千问办公 CN + Intl 聚合 magpie 插件

状态：源码与测试已就绪，位置：`D:\DSH NEXT\Harness\workspace\default-workspace\magpie-qwenwork-unified`。当前会话按约束未执行 `magpie plugin add`、未改用户配置、未重启 magpie。

## 交付内容

- 一个 npm 包：`magpie-qwenwork-unified@1.0.0`。
- 两个真实插件工厂：`QwenWorkAuthPlugin` → `qwenwork`，`QwenWorkIntlAuthPlugin` → `qwenwork-intl`。
- 为什么不是单工厂：本机 `magpie 0.1.6157` 的加载规则把每个导出的函数注册为插件；`auth.provider` 是单值，两个站点必须各自绑定一个 provider id、独立 auth/usage/models 生命周期和凭据隔离。辅助函数放在 `_internal` 导出，属于官方允许的内部测试面。
- 登录：`SITE_CN` / `SITE_INTL` 官方设备码（PKCE）、PAT、access/refresh 导入；凭据按 provider id 隔离。
- 转发：T1 → T2 MaaS 单飞 broker；401 精准失效重试一次；SSE 原样透传；错误码与脱敏统一。
- 红队：同包工具（不是 MCP server/SDK）：`qw_diag`、`qw_selftest`、`qw_redteam`、`qw_config`；默认本地 fixture，零上游调用、零积分消耗；`ctx.abort` 透传，取消是终态。

## 验证

通过（本机 bun 1.4.2）：
```
magpie-bun.exe test tests
```
15 pass / 0 fail / 72 expect calls。

入口形状：
```
exports=QwenWorkAuthPlugin,QwenWorkIntlAuthPlugin,_internal
```

## 装机后验证命令

```
magpie plugin add <此目录>
magpie plugin list --json
magpie provider on qwenwork
magpie provider on qwenwork-intl
magpie provider test qwenwork
magpie provider test qwenwork-intl
magpie tools | findstr magpie-qwenwork
```

## 注意

- 源仓库 `juyou1/magpie-qwenwork-connect` 的协议实现保留；本包在其上加入统一红工具、修 imports、修 runtime 引用、加入显式 `redteam` provider option 和 manifest 更名。
- 运行时尚未做真实账号登录验证；装机后应先只测登录与列模型。