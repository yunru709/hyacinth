# A1 · 核心循环（loop.ts + stages/*）审查报告

## 0. 范围与方法

- 范围：`src/orchestrator/loop.ts`（3251 行）、`src/orchestrator/stages/{input,bypass,context,llm,tools,finalize}.ts`（共约 1389 行）。
- 辅助只读取证：`turn-state.ts`（253 行）、`runtime/defaults.ts`、`runtime/config-schema.ts` 的 maxTurns 相关段。
- 方法：先 `outline` 取 loop.ts 98 个声明定位主链路，再按 `_runInternal`(2293-2856) → `runTurn`(2918-3182) → `checkTextLoop` → 各 stage 的顺序取样；用 `Select-String` 扫 `process.on/once/removeListener`、`maxTurns`、`setInterval` 等风险点。
- 未覆盖（本轮）：`loop-tools.ts` / `loop-provider.ts` / `loop-session.ts` / `loop-cluster.ts` 内部实现（另派）；工具执行器与 provider 流内部的 abort 传递细节仅从调用点观察。

（本文件为进行中版本，随发现逐条追加。）
