# 网关入口与协议契约（域 D1）审查报告

范围：`src/gateway/cli.ts`(1753行) / `tui.ts`(2605行) / `agent-assembly.ts`(989行) /
`src/ui-protocol/index.ts` + `domains/*.ts`(26 域) / `hot-reload/manager.ts` + `watcherSpecs`。
辅助证据：`gateway/server.ts`、`channels/builtin/http-webhook.ts`、`channels/builtin/ui-protocol-session.ts`、
`ui-protocol/transport/ws.ts`、`ui-protocol/server.ts`、`runtime/defaults.ts`、`gateway/runtime-contributions.ts`、
`webui/app.js`（事件/方法两端比对）、`supervisor/shutdown.ts`、`loop-registry.ts`。

方法：outline 建图 → grep 定向取样（SIGINT/process.on、option 定义、hotReload flag、UI_METHOD/UI_EVENT 集合）
→ 只对命中处深读。报告按"确认一条即追加"生成。

状态：进行中（下方结论均为已复核证据）。
