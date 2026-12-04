# 上下文组装与缓存稳定性（域 C1）审查报告

## 0. 范围与方法

**范围（6 文件，约 3500 行）**
- `src/context/composer.ts`（625 行）
- `src/context/section-resolver.ts`（509 行）
- `src/context/compressor.ts`（1071 行）
- `src/context/cache-strategy.ts`（226 行）
- `src/context/router.ts`（597 行）
- `src/context/manifest-defaults.ts`（156 行）

**方法**：先读 composer 主干 → manifest 加载链 → 核对本机 `~/.agent/context-manifest.json`（存在即覆盖）→ 顺 tokenizer / stages/context 消费侧追分母 → compressor / router / section-resolver。辅助证据来自 `src/orchestrator/stages/context.ts`、`src/orchestrator/loop.ts`、`src/context/context-config.ts`、`src/context/manifest-loader.ts`（跨文件才成立）。

**未覆盖**：真实 `cache-trace.jsonl` 统计（本机未取数）；`tokenizer.ts` 只看了文件名与用法，未逐一核编码器（列为待验证）。

---
