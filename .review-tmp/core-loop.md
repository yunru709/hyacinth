# A1 · 核心循环（loop.ts + stages/*）审查报告

## 结论摘要

1. **中断链路是假的**：`ToolExecutor.execute`（tools/executor.ts:43-51）自建超时 controller，外部 abort 信号从不传入；`interrupt()`/Ctrl+C 只能中断 LLM 流。正在跑的 bash/子进程会跑满默认 300s，结果照常写回一个已作废的回合。中断发生在 `runTurn` 内部时，stop 事件还会被记成 `end_turn`（loop.ts:2640），门链（hard 模式）甚至能把已中止的回合改判继续。
2. **主链路骨架清晰，但 `TurnState` 是半个收敛**：stages 用 `{...state}` 传递，loop 再手工拷回 30+ 个 `this.*`；声明式 `reads/writes` 只做注释级契约、无运行时断言，漏拷即静默回退。`ctx.config()` 恒返回 `{}`（loop.ts:2909）——内核层留了一个"静默读空配置"的口子。
3. **熔断与无进展检测存在盲区**：`maxTurns` 未归一化（0/-1 立即停，NaN 永不停）；`tools` 阶段 `toolCalled: true` 与执行结果无关，全部被权限/沙箱/风暴拒绝时 idle 检测永不触发，只能撞 `maxTurns`；`hasPendingToolCalls` 判据恒真，`router.filterHistory` 是死路径。
## 0. 范围与方法

- 范围：`src/orchestrator/loop.ts`（3251 行）、`src/orchestrator/stages/{input,bypass,context,llm,tools,finalize}.ts`（约 1389 行）。
- 辅助只读取证：`turn-state.ts`、`stage-services.ts`、`stage-registry.ts`、`tool-service.ts`、`loop-hooks.ts`、`kernel/hook-bus.ts`、`kernel/pipeline.ts`（runSlot）、`tools/executor.ts`、`loop-tools.ts`（门禁/风暴抑制段）、`runtime/defaults.ts`、`runtime/config-schema.ts`。
- 方法：`read outline` 取 loop.ts 98 个声明定位主链路 → `Get-Content | Select-Object -Skip/First` 批量取样 `_runInternal`(2293-2856)、`runTurn`(2918-3182)、`checkTextLoop`/门链(3189-3320) → 各 stage 全文 → `Select-String` 扫 `process.on/once/removeListener`、`maxTurns`、`setTimeout`、`signal`、`abortController`。
- 未覆盖：`loop-tools.ts` 全文（只读了门禁/风暴/执行段 150-450 与 inline 620-680）、`loop-provider.ts`、`loop-session.ts`、`loop-cluster.ts`、`stages/context.ts` 全文（只看了 catch/signal 相关）、provider 内部流实现。

## 1. 架构速写

- `AgentLoop`（loop.ts）是单会话实例，持有 65+ 私有字段；`run()` 用 `this._runMutex` 串行化（promise 链）。`_runInternal` 是用户回合主循环（`while(true)`），`runTurn` 是一次 LLM 迭代。
- 六个阶段经 `kernel/pipeline.ts` 的 `runSlot('input'|'bypass'|'context'|'llm'|'tools'|'finalize')` 执行，`StageModule.run(state, ctx)`，`ctx` 是 `makeStageCtx()` 每次新建的服务表读取器。
- 状态通道是 `TurnState`（turn-state.ts），stages 读 `state.*`、返回 `{...state, ...}`；loop 侧再手工赋值回 `this.*`。
- 终止判据在 `_runInternal` 的 while 尾部集中：`maxTurns` / `idle_loop` / `loop_guard` + `result.stop`。stop 事件由 `appendEvent` 单一写者落盘（L2685）。
- 门链 `resolveStopGates`：goal → verification → evidence，只在 `stop=true` 时执行。

## 2. 发现清单

### [P0-1] 用户中断（interrupt/Ctrl+C）无法中断正在执行的工具，"停止"只对 LLM 流生效

- 位置：`src/tools/executor.ts:43-51`、`src/orchestrator/loop.ts:3356`、`src/orchestrator/loop-tools.ts:703`
- 证据：
  ```ts
  // tools/executor.ts
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), this.defaultTimeout);
  const result = await runAttributed({...}, () => tool.execute(toolCall.input, controller.signal));
  ```
  ```ts
  // loop-tools.ts:703（inline 路径）—— 用的是 ctx.abortController
  () => tool.execute(input, ctx.abortController?.signal ?? undefined),
  ```
  `ToolExecContext.abortController` 由 `loop.ts:3356` 的 `this.abortController` 传入；`ToolExecutor.execute` 收到 `toolCall` 后**自己 new 一个 controller**，`ctx.abortController` 与它无关。
- 影响：用户按 Ctrl+C 时，`this.abortController.abort()` 只让 LLM 流 break；正在跑的 bash/子进程/长 IO 工具不受影响（批量路径完全不受影响；inline 路径依赖工具自身实现是否监听传入 signal，但 executor 的 timeout controller 仍独立）。表现为"按了 Ctrl+C 还在跑"，且工具跑完的结果写回一个已经不该继续的会话。
- 建议：`ToolExecutor.execute` 接受外部 signal（`execute(tc, signal?)`，内部 `AbortSignal.any([timeoutCtl.signal, external])`），`runToolDispatch` 与 `runToolInline` 都把 `ctx.abortController?.signal` 传下去；executor 层面要区分"超时"与"用户取消"（当前 catch 里只认 `controller.signal.aborted`，两者混为 "timed out"）。
- 置信度：已证实（代码路径明确）。疑似扩展：inline 路径的 signal 是否真的被工具消费，需要逐个工具核实。


- 位置：`src/tools/executor.ts:43-51`、`src/orchestrator/loop.ts:3355`（`abortController: this.abortController`）、`src/orchestrator/loop.ts:1080-1085`（`interrupt()`）
- 证据：
  ```ts
  // tools/executor.ts:43-52 —— 自建超时 controller，与外部 signal 无关
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), this.defaultTimeout);
  const result = await runAttributed({...}, () => tool.execute(toolCall.input, controller.signal));
  ```
  ```ts
  // loop.ts —— interrupt() 只 abort this.abortController
  interrupt(): void { this.interrupted = true; this.abortController?.abort(); ... }
  ```
  `runToolDispatch` 把 `ctx.abortController` 放进 ToolExecContext（loop.ts:3355），但 `ToolExecutor.execute` 从不读它：`execute(toolCall)` 签名里就没有 signal 参数（executor.ts:31）。批量路径（`executeParallel`，loop-tools.ts:410）与顺序路径（loop-tools.ts:418 `ctx.toolExecutor.execute(...)`）都走这条。
- 影响：Ctrl+C 只中断 LLM 流；正在跑的 bash / 子进程 / 大文件读写继续跑满 300s 默认超时，且**跑完后结果照常写回 conversation**（tools 阶段在 signal 之外）。用户看到"按了停止还在动"，且中断后会话被一个已作废的工具结果污染（后续 compose 会把它当有效上下文）。
- 建议：`ToolExecutor.execute(tc, externalSignal?)` 用 `AbortSignal.any([timeoutCtl.signal, externalSignal])` 传给工具；`runToolDispatch`/`runToolInline` 传入 `ctx.abortController?.signal`；catch 里区分"超时"（timeoutCtl.aborted）与"用户取消"（external.aborted），后者应返回 `[interrupted]` 而不是 "timed out"。
- 置信度：已证实（`execute` 签名 + 调用点均无 signal 透传）。补充：inline 路径（loop-tools.ts:703）确实把 `ctx.abortController?.signal` 传给了 `tool.execute`，但该工具若同时又被批量路径执行则不受控——两条路径对 abort 的支持**不一致**，本身就是 P1 级的一致性问题。
### [P1-1] `_runInternal` 的异常路径不写 stop 事件，回合状态悬空

- 位置：`src/orchestrator/loop.ts:2837-2856`
- 证据：
  ```ts
  } catch (error: unknown) {
    await this.loopHooks.emit('onTurnError', {...}).catch(() => {});
    this.outputHandler?.onStatus?.(`Agent error: ${message}`, 'error');
    throw error;
  } finally {
    process.removeListener('SIGINT', onSigInt);
    this.abortController = null;
  }
  ```
  `finalStopReason` 只在 while 内 break 时赋值（L2564/2641/2653/2664/2675），stop 事件写入在 L2685 `if (finalStopReason)`；异常路径直接跳过。
- 影响：LLM 抛错、工具 executor 之外的异常（如 `pipeline.runSlot` 抛、`conversationStore.append` 磁盘满）会让会话既无 stop 事件也无 stopReason。重启/回放时这一回合无终态；`Layer` 上层的 `turnActive` 在 finally 里复位，但 `turnRecorder.endTurn` 在 finalize 内（正常路径）——异常时不执行，回滚锚点悬空。
- 建议：异常路径也写一条 `stop` 事件（reason `error`，附 message），或至少给 `TurnRecorder` 一个 `abortTurn()`。同时 `turnRecorder.endTurn()` 应移到 driver 的 finally。
- 置信度：已证实。

### [P1-2] `maxTurns` 在 0 / 负数 / Infinity / NaN 时行为退化，且只在 while 尾部检查

- 位置：`src/orchestrator/loop.ts:848`、`:2659`、`:2178`；`src/runtime/defaults.ts:48`（100）
- 证据：
  ```ts
  this.maxTurns = maxTurns ?? getDefaultConfig().session.maxTurns;   // 848
  if (turnCount >= this.maxTurns) { ... finalStopReason = 'max_turns'; break; }  // 2659
  ```
  `subscribeConfig` 的 `setMaxTurns: (n) => { this.maxTurns = n; }`（L2178）直接赋值，无归一化。
- 影响：
  - `0` / 负数 ⇒ 第一轮之后立即 `max_turns` 停（`turnCount=1 >= 0`），即"一发即停"。用户若把 0 理解成"无限制"（常见约定），行为相反。
  - `Infinity` ⇒ 永不熔断（可能是有意，但 UI 显示"硬上限"语义冲突）。
  - `NaN` ⇒ 比较恒 false，**熔断静默失效**（用户输入非法值无提示）。
  - 只在 while 尾部检查：`turnCount` 在第 1 轮之前为 0，第一轮必然执行（正常）；但如果 `runTurn` 内部抛错，熔断不计入。
- 建议：构造与 `setMaxTurns` 处统一归一化（`Number.isFinite(n) && n > 0 ? Math.floor(n) : 恢复默认/抛错`），并对 0 定义明确语义（关掉 or 默认）。`turn-state.ts` 里应记录 `maxTurns` 以便测试。
- 置信度：已证实（逻辑直读）。"用户输入 NaN" 路径需确认 `config-center` 是否做类型校验（本轮未核，标疑似）。

### [P1-3] `idleTurnCount` 与 `maxTurns` 的判定顺序导致 maxTurns **可能被空转提前覆盖**，且两类计数共用同一个 turnCount，语义混杂

- 位置：`src/orchestrator/loop.ts:2648-2667`
- 证据：
  ```ts
  if (!result.toolCalled && idleTurnCount >= IDLE_TURN_LIMIT) { ... 'idle_loop'; break; }
  if (turnCount >= this.maxTurns) { ... 'max_turns'; break; }
  ```
- 影响：`idle_loop` 优先于 `max_turns`，属合理设计；但 `IDLE_TURN_LIMIT=3` 是硬编码常量（未走 configCenter），与 `repair.*` 其他开关风格不一致；且 `turnCount` 包含异步注入/截断续写触发的"继续"，导致 maxTurns 实际消耗得比用户预期快（注入也算轮）。
- 建议：`IDLE_TURN_LIMIT` 挪到 config（`session.idleTurnLimit`）；文档/注释明确"maxTurns 计的是迭代轮，不是工具调用数"。
- 置信度：已证实（硬编码 2450 行）。

### [P1-4] LLM 阶段 `ctx.signal?.aborted` 只在流事件循环**头**检查，中断后流内已排队的 inline 工具仍会全部执行

- 位置：`src/orchestrator/stages/llm.ts:218`、`:266-268`
- 证据：
  ```ts
  for await (const event of stream) {
    if (ctx.signal?.aborted) break;
    ...
    if (event.type === 'TOOL_USE') { ... inlineToolPromises.push(toolService.executeSingleInline(...)); }
  }
  ...
  if (inlineToolPromises.length > 0) { await Promise.allSettled(inlineToolPromises); }
  ```
- 影响：Ctrl+C 后 break 出循环，但已 push 的 inline 工具 promise 不检查 signal，`Promise.allSettled` 会等待它们跑完（无超时，除了各自 executor 的 300s 默认）。叠加 P0-1 ⇒ 中断后仍会写文件/改状态，且会等最多 5 分钟。
- 建议：break 后对 pending inline 工具发 abort（传同一个 signal，见 P0-1）；`allSettled` 加一个上限（如 5s）后 `Promise.race` 返回，让它们后台收尾。
- 置信度：已证实。

### [P1-5] `finalize` 一次性写完 `turnRecorder.endTurn()`，但 tools 阶段已 `recordPreState`、异常则锚点悬空

- 位置：`src/orchestrator/stages/finalize.ts:43-49`、`src/orchestrator/loop-tools.ts:383-393`
- 证据：
  ```ts
  // finalize.ts
  const turnRecorder = ctx.get('turnRecorder');
  if (turnRecorder) { turnRecorder.endTurn().catch(...); }
  ```
  ```ts
  // loop-tools.ts（在 execute 之前）
  if (ctx.turnRecorder) { ... ctx.turnRecorder.recordPreState(...); }
  ```
- 影响：`recordPreState` 是 fire-and-forget（未 await，需要看 turn-recorder 实现确认），`endTurn` 在 finalize 异步 `.catch()`。若 tools 阶段执行后 LLM 抛错（新一轮 compose/append），finalize 不执行 ⇒ 回合永不 endTurn，回滚快照堆积。
- 建议：`endTurn` 移到 `_runInternal` 的 `finally`，并给 finalize 返回一个 `ended` 标记避免重复。
- 置信度：已证实（finalize 只在正常 runTurn 返回时执行）。

### [P1-6] `checkTextLoop` 只追加反思消息，不直接产生终止判据

- 位置：`src/orchestrator/loop.ts:3189-3204`
- 证据：
  ```ts
  private async checkTextLoop(textParts: string[]): Promise<void> {
    ... const { loop, reflection } = this.loopGuard.checkTextOutput(fullText);
    if (loop && reflection) { await this.conversationStore.append(...); this.outputHandler?.onStatus?.(reflection, 'warn'); }
  }
  ```
- 影响：`checkTextLoop` 只有"追加反思消息"一个副作用；是否停止依赖 `loopGuard.escalated`（while 尾部 L2670）。若 LoopGuard 内部 `escalated` 阈值大于 idleTurnLimit，文本循环会先被 idle_loop 停掉，reason 误导。并且反射消息是 user 角色，会干扰 conversation 结构的"连续 user"守卫（虽然后续 `checkTextLoop` 只在有文本轮调用）。
- 建议：把 `checkTextLoop` 的 `loop` 触发直接映射为一个显式 stopReason（`text_loop`），不要只靠 guard 内部累加升级。
- 置信度：疑似（需要 `LoopGuard.checkTextOutput/escalated` 的实现细节；本轮未读 `repair/loop-guard.ts`）。

### [P1-7] stages 与 loop 之间的状态回读是手工逐字段，漏拷即静默回退（声明式契约未能兜住）

- 位置：`src/orchestrator/loop.ts:3099-3115`、`:3133-3146`、`:3151-3157`；对比 `src/orchestrator/stages/context.ts` 的 `writes`
- 证据：
  ```ts
  const ct = await this.pipeline.runSlot('context', stateRef, this.makeStageCtx());
  const messages = ct.messages;
  ...
  this.lastContextTokens = ct.lastContextTokens;
  this.clusterService.setNeedsCompression(ct.needsCompression);
  this.needsAggressiveCompress = ct.needsAggressiveCompress;
  ...
  this.pendingImpactInfo = ct.impactInfo;
  const lt = await this.pipeline.runSlot('llm', stateRef, this.makeStageCtx());
  ...
  const tt = await this.pipeline.runSlot('tools', stateRef, this.makeStageCtx());
  this.recentToolNames = tt.recentToolNames;
  ```
- 影响：任一 stage 新增一个需要持久到 `this.*` 的字段，必须同时在 loop 侧加一行；`turn-state.ts` 的 `reads/writes` 声明与 loop 的拷回没有交叉校验（`stage-registry` 只校验 slot impl 一致性）。当前 `ct.zoneBreakdown`、`ct.lastContextTokens` 之外，`ct.contextDirty` / `ct.uncompressedMsgs` / `ct.lastUserTextMsg` 等**未**回读——它们是否被 loop 后续使用需逐个确认；若使用则已断链。
- 建议：把 `SessionState`（turn-state.ts 里已设计）真正落地为 loop 持有的单一对象，stages 直接读写它，而不是 `{...state}` + 手工拷回；或至少让 pipeline 在 dev 模式对 `writes` 字段做"stage 返回值 vs 调用方实际读取"的断言。
- 置信度：已证实（结构性问题）。

### [P1-8] `makeStageCtx().config()` 返回空对象——stages 里若有 `ctx.config()` 调用则**静默读到空配置**

- 位置：`src/orchestrator/loop.ts:2909-2912`
- 证据：
  ```ts
  config: <T = Record<string, unknown>>() => ({}) as T,
  ```
- 影响：stages 目前大多走 `ctx.get('configCenter')`，但 kernel 层暴露的 `ctx.config()` 是个永远空的对象（`as T` 强转），任何将来/插件用它拿配置都会拿到空值且无报错；这是"类型逃逸 + 静默错误"的组合。
- 建议：`config()` 从 configCenter 取真实值，或在 dev 模式抛 `not implemented`。
- 置信度：已证实。

### [P2-1] `_runInternal` 里 `postAssistantOutput`/`iterAssistant` 用 `extractTextContent(m.content as any)`，any 逃逸

- 位置：`src/orchestrator/loop.ts:2624`、`:2719`
- 证据：`const text = extractTextContent(m.content as any);`
- 影响：`MessageContent` 的联合类型在此被绕过；若内容为数组且元素为 tool_result，提取行为依赖 `extractTextContent` 的实现（本轮未核）。
- 建议：`extractTextContent` 接受 `MessageContent` 并内部做判别。

### [P2-2] `IDLE_TURN_LIMIT` 与 `CACHE_TURNS_MAX` 的魔数风格不一致（一个模块常量，一个导出的常量）

- 位置：`src/orchestrator/loop.ts:2450`；`src/orchestrator/stages/llm.ts:44`
- 证据：`const IDLE_TURN_LIMIT = 3;` vs `export const CACHE_TURNS_MAX = 200;`
- 影响：可配置性不一致（见 P1-3）。

### [P2-3] `llm.ts` 的 `stopReason` 从 `router.onStop` 后写，但 `state.stopReason` 在流循环外被覆盖时没有区分"未收到 stop"与"收到空 reason"

- 位置：`src/orchestrator/stages/llm.ts:180`、`:409`
- 证据：`let stopReason: string | undefined;` → `router.onStop = (reason) => { stopReason = reason; }` → `return {...state, stopReason}`；finalize 里 `state.stopReason || 'end_turn'`。
- 影响：compatible 族上游提前关连接时 `stopReason` 为 undefined，finalize 静默视为 `end_turn`（注释 2527-2534 已描述 `incomplete` 的合成路径，此处只记录潜在空白）。若某 provider 不发 STOP，则 truncation 续写路径不触发。
- 建议：llm 阶段结束时若 `stopReason===undefined` 且流正常结束，显式写 `'incomplete'`，让上层可观测。

### [P2-4] `checkTextLoop` 的 `reflection` 消息用 user 角色追加到 conversation，会改变"最后一条 user 消息"语义

- 位置：`src/orchestrator/loop.ts:3195-3201`；影响与 `_runInternal` 的 postTurn 反查 `for i... if (m.role==='user' && text) { postUserInput = text; break; }`（L2717-2726）冲突：postTurn 取到的 `postUserInput` 会是反射消息，而不是真实用户输入。
- 建议：反射消息用 `system` 或独立事件类型。

### [P1-9] `context.ts` 后台压缩的 Promise 链在跨调用边界上持有**已被替换的** `history`：失败无人接、且完成结果会覆盖更晚的历史

- 位置：`src/orchestrator/stages/context.ts:367-369`、`:505-540`（Step 2 异步分支）、`:515-520`（替换逻辑在 Step 1）
- 证据：
  ```ts
  // Step 1：消费上一轮的后台压缩结果
  if (pendingCompression) {
    const compressionResult = await pendingCompression;
    pendingCompression = null;
    if (compressionResult) {
      const compressedHistory = compressionResult.messages;
      await store.replace(sessionDir, compressedHistory);   // ← 整体覆盖 conversation.jsonl
  ```
- 影响：`pendingCompression` 是 loop 字段，跨**用户回合**持有。Step 2 异步分支交给 compress() 的快照属于"发起那一轮"的历史；下一轮 Step 1 `store.replace` 无条件整体覆盖文件。若这之间发生了重启恢复/`switchSession`/多会话共享同 sessionDir（`session.sharedLoop`）或外部写入，覆盖会丢掉新增行。另外该 Promise 若 reject 且没人 catch（Step 1 是唯一 await 点）⇒ node 进程级 unhandledRejection。
- 建议：压缩结果应带"基于第 N 行"的版本号，`store.replace` 前校验磁盘当前行数 ≥ 基线，否则放弃或合并；`pendingCompression` 在发起处挂 `.catch(() => null)` 保证不逃逸。
- 置信度：疑似（并发覆盖需 sessionDir 共享/重启才触发；unhandledRejection 需确认发起处是否有 catch —— 本轮未读到 Step 2 的赋值处，标记待验）。

### [P1-10] 反射消息以 `user` 角色落盘，下一轮被当作"用户新输入"重新注入（与 P2-4 同源，此处补全链路证据）

- 位置：`src/orchestrator/loop.ts:3195-3201`（写入）、`:2717-2727`（postTurn 反查）、`input.ts:40-45`（input 阶段反查）
- 证据：
  ```ts
  // checkTextLoop：反射消息以 user 角色追加
  const loopMsg: Message = { role: 'user', content: { type: 'text', text: reflection } };
  await this.conversationStore.append(this.sessionDir, loopMsg);
  ```
  ```ts
  // input 阶段（下一轮）：取最后一条 user 文本作为 userInput
  const lastUserTextMsg = [...raw].reverse().find((m) => m.role === 'user' && hasTextContent(m.content));
  ```
- 影响：反射消息落盘后，**下一轮** input 阶段会把它当作 `lastUserTextMsg`，从 history 中剥离并当作"本轮用户输入"重新注入 —— 即把上一轮的反思提示当成用户新消息。同时在 `hasFreshUserInput` 判定下可能改变续轮判定（末尾是 user 文本 ⇒ 视作新输入）。这是"体系自己制造的伪用户消息"。
- 建议：反射消息改用 `role: 'system'`（或独立事件 + 下轮作为 Zone 注入），不要写进 conversation 的 user 槽位。
- 置信度：已证实（两处判据都在源码里，链式推导成立）。实际触发需 loopGuard 判 loop 且恰好继续轮；`checkTextLoop` 触发后如果 `escalated` 立即停，则不会污染下一轮 —— 建议的测试：构造 `checkTextOutput` 返回 loop=true 且 escalated=false，断言下一轮 `userInput` 不被反射文本污染。

### [P1-11] `stages/tools.ts` 的 `toolCalled: true` 与实际执行结果无关：全部被权限/sandbox/风暴抑制时仍然 `toolCalled: true`，导致 idle 检测永不触发

- 位置：`src/orchestrator/stages/tools.ts:88-96`；`src/orchestrator/loop-tools.ts:157-176`、`:262-290`
- 证据：
  ```ts
  return { ...state, toolCalled: true, recentToolNames, activePlan, inlineToolExecuted: false, inlineToolResults: new Map() };
  ```
  而 `execOutcomes` 里可以是全部 `ok: false`（权限拒/沙箱拒/风暴抑制，每条都写了一条 tool_result）。
- 影响：模型反复调用被拒工具时，`toolCalled=true` ⇒ `idleTurnCount` 恒 0 ⇒ 只能靠 `maxTurns` 或 `LoopGuard.escalated` 兜底。若模型每轮换一个被拒工具名，LoopGuard 的"重复"判定不命中 ⇒ 最多 100 轮无效迭代。
- 建议：`tools.ts` 计算 `anyOk = execOutcomes.some(o => o.ok)`；全 false 时应当算作"无进展"（单独计数器，或以 `toolCalled: anyOk` 但保留 `hadToolCalls` 语义供 finalize 判定 —— 注意 finalize 的 `toolCalled` 是"继续下一轮"，语义要拆成两个字段）。
- 置信度：已证实（代码路径清晰）。

### [P1-12] `input` 阶段的 `hasPendingToolCalls` 判据是"历史中**曾经**出现过 tool_use"，恒真，与注释宣称的"未消费的 tool_use"不符

- 位置：`src/orchestrator/stages/input.ts:57-59`
- 证据：
  ```ts
  const hasPendingToolCalls = raw.some((m) => m.role === 'assistant' && hasToolUseContent(m.content));
  ```
  注释：`/** 历史中是否有未消费的 tool_use（续轮判定） */`（turn-state.ts:95-96）
- 影响：任何用过工具的会话里它恒为 true，于是 `context.ts:192-194` 的 `router.filterHistory` 分支永不执行，`context.ts:394` 的压缩后剥离 lastUser 也被跳过。input 阶段自己的注释（L50-52）已经指出"曾用宽判据导致重复注入"，现在这个字段名和语义仍然名不副实；它实际等价于 `history.length > 0 && everUsedTools`。
- 建议：改名为 `everUsedTools`，或真正实现"尾部是否悬空 tool_use"（检查 raw 末尾连续 tool_result 是否对应未回填的 tool_use）。当前语义下 `filterHistory` 是死路径，应删掉或明确默认行为。
- 置信度：已证实（判据源码 + 两处消费点）。

### [P1-13] 每轮 `await statsManager.increment(...)` 串行落盘；回合级 `bypassManager.postTurn` 阻塞 `run()` 返回

- 位置：`src/orchestrator/loop.ts:2614`、`:2636`、`:2743`
- 证据：
  ```ts
  await this.statsManager.increment(this.sessionDir, 'turn_count', 1);
  ...
  this.bypassManager.postTurn(iterCtx).catch(() => {});   // 迭代级：fire-and-forget ✓
  ...
  await this.bypassManager.postTurn(postCtx);              // 回合级：await，阻塞 run 返回
  ```
- 影响：`statsManager.increment` 每轮一次磁盘写（若内部是读-改-写则 O(n) 且竞态）；回合级 `postTurn` await 意味着"用户消息处理完成"要等旁路 Agent 的完整审查跑完 ⇒ 渠道侧响应延迟（注释 2794-2796 已承认 backfill 会"拖住 loop.run 的 resolve"）。这是**响应时间与旁路质量耦合**。
- 建议：回合级 postTurn 改为后台队列（已有 `postTurn` 的后台形态？需确认），或设定硬超时。
- 置信度：疑似（需 statsManager.increment 实现确认是否真落盘；postTurn 的耗时取决于旁路 Agent 实现）。

## 3. 结构性意见

1. **`TurnState` 是"半途收敛"**：stages 之间用不可变 `{...state}` 传递，但 loop 侧仍持有 65 个可变字段并手工同步。真正的问题是 loop 的字段即"会话状态"的唯一真源，stages 只是它的投影。建议把 `SessionState` 作为 loop 持有的单一对象，`TurnState` 只承载**迭代内**产物，且 loop 不拥有 `history/currentSummary` 等跨回合字段。
2. **"单一写者"做得对，但异常路径漏了**：stop 事件单一写者（L2685）是好结构，但 catch 直接 throw。建议引入 `finally` 的"终态补齐"（见 P1-1）。
3. **阶段性状态校验缺一层**：`stage-registry` 只校验 id，`pipeline` 只校验 `reads/writes` 是注释级契约（无运行时断言）。建议 dev 模式下 `runSlot` 对 stage 返回值做"writes 声明字段确实在返回对象里"的断言。
4. **`makeStageCtx` 每轮 new 但 `sessionDir` 是 set 到 stageServices 里的全局表**：`this.stageServices.set('sessionDir', this.sessionDir)` 在 runTurn 开头；多会话共用一个 loop 实例时（`sharedLoop`）会串。需确认 `sharedLoop` 语义（`config-schema.ts:73` 有 `sharedLoop?: boolean`）。
5. **工具执行与主循环的耦合点（abort）本应是最薄的一层，却是最松的一层**：见 P0-1。

## 4. 明确的"不是问题"（查过确认合理）

- `process.once('SIGINT')` + `finally { process.removeListener('SIGINT', onSigInt) }`：配对完整（L2331/L2853），不会累积监听器。
- `run()` 用 `_runMutex` 串行化同一 loop 的多回合：正确，且 `finally` 复位 `turnActive`。
- `stop 事件单一写者`：L2685 `if (finalStopReason)` 之后的 `appendEvent(...).catch` 处理了写入失败，不阻断主流程。
- `llm.ts` 的 Buffer/Stream 消费循环中 `ctx.signal?.aborted` 检查在循环头，配合 provider 的 `createStream(messages, tools, signal)` 能中断 LLM 流本身（signal 传入 createStream 已核实，L98）。
- `finalize` 的判停顺序（goalStatus → suspendStatus → sayStatus → toolCalled）与注释一致，逻辑正确。
- `stages/llm.ts` 的 thinking-only 泄漏防护（L334-341）条件 `toolCalls.length === 0` 已覆盖工具轮，正确。

## 2.5 补充发现（第二批取样）

- `LoopGuard.checkTextOutput/escalated` 的实际阈值，以及 `checkTextLoop` 与 `idleTurnLimit` 的联动（P1-6 的严重度取决于此）。
- `turn-recorder.ts` 的 `recordPreState` 是否 await、`endTurn` 幂等性（影响 P1-5）。
- `context.ts` 全文：`contextDirty` / `uncompressedMsgs` 是否被 loop 使用（P1-7 的"断链"判断）。
- `stageServices.set('sessionDir')` 在多会话 `sharedLoop` 下的并发安全。
- `Provider.createStream` 内部对 signal 的消费程度（是否只 abort fetch 而不 abort SDK 的 stream reader）。




### [P1-14] 会话统计口径不一致：`getTurnInfo` 的 `turnCount` 有两个真源（`stats.turn_count` 与 `currentTurn`），UI 状态栏会跳变

- 位置：`src/orchestrator/loop.ts:1088`、`:2223`；`src/gateway/tui-session-cmds.ts:72`
- 证据：
  ```ts
  // loop.ts:2223 —— 每回合结束事件
  this.outputHandler?.onEvent?.('message.turn_info', this.getTurnInfo(this.currentTurn ?? 0, 0));
  // tui-session-cmds.ts:72 —— 状态栏刷新
  refreshStatus(getLoop().getTurnInfo(newStats.turn_count ?? 0, newStats.current_context_tokens ?? 0));
  ```
- 影响：`currentTurn` 是 loop 实例级迭代号（永不重置，注释 L2574-2575 自述），`stats.turn_count` 是持久化累计且每轮 `increment` 再 +1（L2614）⇒ 同一语义被两条路径以不同频率刷新，UI 会在"迭代号"与"回合数"之间跳变；重启后两者更是从不同起点走。
- 建议：`getTurnInfo` 的参数语义显式化（iteration vs turn），状态栏只读其中一个真源。
- 置信度：已证实（两处调用点 + stats 自增）。

### [P1-15] `updatePlanProgress` 原地改写 `Plan`，且仅凭"工具名出现在 step.selectedTools"就把步骤标 completed

- 位置：`src/orchestrator/planner.ts`（`updatePlanProgress`）；调用点 `src/orchestrator/stages/tools.ts:60`
- 证据：
  ```ts
  updatePlanProgress(plan: Plan, toolName: string): Plan {
    for (const step of plan.steps) {
      if (step.status !== 'pending' && step.status !== 'in_progress') continue;
      if (step.selectedTools.includes(toolName)) { (step as { status: string }).status = 'completed'; break; }
    }
    return plan;
  }
  ```
- 影响：① 原地改写传入对象（`activePlan` 是 loop 引用），`{...state, activePlan}` 的"不可变"是假的；若 plan 已落盘（plan-store），错误进度会被保存。② 同一工具出现在多个 step 时只会标第一个 `break`，且一次调用 ≠ 步骤完成 ⇒ 进度虚高。③ `(step as { status: string })` 是类型逃逸。
- 建议：按 `step.id` 匹配而不是工具名；拷贝后修改；status 用判别联合。
- 置信度：已证实。

### [P2-5] `recentToolNames` 每批覆盖而非累积，字段名与语义不符

- 位置：`src/orchestrator/stages/tools.ts:56`（`const recentToolNames = toolCalls.map((tc) => tc.name);`），回读 `loop.ts:3153`
- 影响：`turn-state.ts:208` 注释为"近期工具调用（bypass preTurn 参考）"，`loop.ts:2736` 的 `toolCallsThisTurn` 也读它 ⇒ 只看到**本轮最后一批**工具，跨批历史丢失。
- 建议：改名 `lastToolBatch`，或按环形窗口累积。
- 置信度：已证实（唯一赋值点）。

### [P2-6] `turnCacheFrom` 用数组下标做窗口起点，与 `CACHE_TURNS_MAX=200` 的环形裁剪冲突

- 位置：`src/orchestrator/loop.ts:2249`、`:3127`、`:3139`；`src/orchestrator/stages/llm.ts:44`、`onUsage` 内 `splice`
- 证据：
  ```ts
  this.turnCacheFrom = this.cacheTurns.length;   // 回合开始：记下标
  ...
  turns: [...this.cacheTurns],                    // llm 阶段拷贝
  ...
  this.cacheTurns = lt.cacheStats.turns;          // 回读整表（已按 200 裁剪）
  ```
- 影响：会话超过 200 条缓存记录后，`slice(turnCacheFrom)` 的起点已失效 ⇒ 回合均值窗口错位或为空。
- 建议：窗口起点用记录时间戳/id，而不是下标；或固定容量环形缓冲 + 写指针。
- 置信度：已证实（代码路径）；触发需单会话累计 > 200 轮 LLM 迭代。

### [P2-7] `applyGoalGate` 里 `saveGoalState(...)` 的调用既未 await 也未 catch

- 位置：`src/orchestrator/loop.ts`（applyGoalGate 内：`this.goalState.nudges++; saveGoalState(this.sessionDir, this.goalState);`）
- 影响：若 `saveGoalState` 是 async，则未被 await ⇒ 未处理 rejection（`node --unhandled-rejections=throw` 下进程退出）；若是同步写，则在门链里做同步 IO。
- 建议：确认签名后显式 `await`/`.catch()`。
- 置信度：疑似（需读 `src/orchestrator/goal.ts` 的 `saveGoalState` 实现，本轮未覆盖）。

## 6. 终止原因枚举（穷尽性核查）

`finalStopReason` 的全部取值（grep 源码）：`interrupted`(L2564)、`end_turn`（finalize 默认）、`goal_achieved`、`suspended`、`say_submitted`、`say_failed`、`idle_loop`、`max_turns`、`loop_guard`；门链中间态 `verification_pending`/`evidence_pending`/`goal_pending` 是 `stop=false`，不落盘；截断续写 `length`/`max_tokens`/`incomplete` 改判继续，也不落盘。

- **问题 A**：全部是散落字符串字面量，`TurnState.stopReason` 类型是 `string | undefined`，没有 union。新增出口不会有任何编译期提醒去更新 UI/回放/自动化桥。
- **问题 B**：`interrupted` 只在 while 头部（L2462）被采信；`runTurn` 内部中断最终走 L2640 `result.stopReason ?? 'end_turn'` ⇒ **中断被记成 end_turn**（见 P1-16）。
- **问题 C**：`resolveStopGates` 不感知中断，硬模式门链可把已中止的回合拽回继续（见 P1-17）。

### [P1-16] 用户中断在正常路径上被记录成 `end_turn`

- 位置：`src/orchestrator/loop.ts:2462`（唯一采信点）、`:2640-2643`、`:1080-1085`
- 证据：
  ```ts
  if (this.interrupted) { ... finalStopReason = 'interrupted'; break; }        // 2462，只在 while 头
  if (result.stop) { finalStopReason = result.stopReason ?? 'end_turn'; break; } // 2640
  ```
  llm 阶段吞掉 AbortError（`isAbortError` 分支不重抛，llm.ts:253-260）⇒ finalize 给出 stop=true ⇒ 走 2640，`interrupted` 再没机会被读到。
- 影响：回放/统计/自动化桥无法区分"用户中止"与"自然结束"。
- 建议：L2640 前先判 `this.interrupted` 并强制 reason；或让 llm 阶段在中断时返回专属 stopReason。
- 置信度：已证实（控制流直读）。

### [P1-17] `resolveStopGates` 不感知中断，硬模式门链可把已中止的回合改判继续

- 位置：`src/orchestrator/loop.ts:2564-2570`、`:3213-3260`
- 证据：
  ```ts
  if (result.stop) {
    result = await this.resolveStopGates(result);
    if (wasTentativeStop && !result.stop) idleTurnCount = 0;
  }
  ```
  `applyVerificationGate` / `applyEvidenceGate` 在 `mode==='hard'` 时返回 `{ stop:false }`。
- 影响：中断后的回合被注入一条验证/证据提示并继续循环 ⇒ 下一轮 `runTurn` 照常 `createStream`（无中断前置检查）。当前能"自愈"只因 `this.abortController` 仍是同一个已 abort 的实例（finally 才置 null），请求立即失败——依赖副作用而非显式逻辑。
- 建议：门链入口 `if (this.interrupted) return result;`；`runTurn` 开头加中断短路。
- 置信度：已证实。

## 7. 建议补的测试（具体行为）

1. 中断 × 工具：`interrupt()` 后断言 `ToolExecutor.execute` 拿到的 signal 已 aborted、结果文案是"用户取消"而非"超时"（P0-1）。
2. 中断 × stop 事件：在 `runTurn` 内部中断，断言落盘 `stop.reason === 'interrupted'`（P1-16）。
3. `maxTurns` 边界：`0 / -1 / Infinity / NaN` 四种取值下 `run` 的终止行为（P1-2）。
4. 全拒工具轮：一批工具全被 `beforeToolExecute` 剔除，断言 N 轮后以 `idle_loop` 终止（P1-11）。
5. 异步压缩 × 切会话/重启：Step 2 发起后台压缩后立即 `switchSession`，断言 `store.replace` 不丢新行（P1-9）。
6. 反射消息污染：构造 `checkTextOutput` 返回 `{loop:true}` 且 `escalated=false`，断言下一轮 `input` 的 `userInput` 不是反射文本（P1-10）。
7. 契约回读：给 context 阶段新增一个 `TurnState` 写入字段而 loop 侧不回读，断言 dev 模式 pipeline 报错（P1-7 修复目标）。