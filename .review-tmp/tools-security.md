# B1：工具执行与安全边界 审查报告（安全优先）

## 0. 范围与方法

**范围（严格限定）**
- `src/tools/bash.ts` / `write.ts` / `edit.ts` / `read.ts` / `glob.ts` / `grep.ts` / `http-request.ts`
- `src/tools/python-bridge/executor.ts`（含 `bridge.ts`）
- `src/tools/runtime-control/{restart,interrupt,toggle}.ts`
- `src/tools/path-safety.ts` — **经 glob 确认不存在**
- 围栏实际落点（被上述文件直接依赖，仅作为"围栏函数在哪"的取证）：`src/tools/path-sandbox.ts`、`src/tools/side-effect.ts`、`src/kernel/security/{policy,command-policy}.ts`

**方法**：glob 确认文件存在性 → 批量取样（`Get-Content | Select-Object -Skip/First`）→ 对围栏/命令策略/网络校验三条主链完整读 → 逐条追加。

**未覆盖**：`read-gate.ts`/`file-tracker.ts` 内部实现（只按其调用面判断语义）、`generate-media`/`git-tool`/`mcp` 等其他 exec 类工具、`kernel/security/guards.ts` 的 canary 完整性。

---

