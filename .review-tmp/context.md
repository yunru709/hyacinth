# 上下文组装与缓存稳定性（域 C1）审查报告

## 0. 范围与方法

**范围（6 文件，约 3180 行）**
`src/context/composer.ts`(625) · `section-resolver.ts`(509) · `compressor.ts`(1071) · `cache-strategy.ts`(226) · `router.ts`(597) · `manifest-defaults.ts`(156)

**方法**：composer 主干 → manifest 加载链 → 核对本机 `~/.agent/context-manifest.json`（存在即覆盖）→ 追 token 分母的三条来源（loop / composer / compressor）→ compressor 分层与配对修复 → router 路由与时间戳注入 → section-resolver 提示词加载与变量替换。跨文件证据来自 `orchestrator/stages/context.ts`、`orchestrator/loop.ts`、`orchestrator/loop-cluster.ts`、`context/manifest-loader.ts`、`context/context-config.ts`、`context/tokenizer.ts`、`gateway/config-wiring.ts`、`gateway/bootstrap-wiring.ts`、`gateway/context-sources.ts`。

**未覆盖**：未取本机真实 `cache-trace.jsonl` 做量化复核（P0-1、P1-1 的触发频率据此为"已证实但未量化"）；provider 侧不在本域。

---

## 1. 架构速写

一次请求的上下文链：`stages/context.ts` →（`router.filterHistory` / `historyTransform`）→ `LayeredContextComposer.compose()` → 逐 zone `assembleZone()` → 每 section `resolveSection()`（static/runtime/retrieval/conditional + bypass 注入）→ 按 role 合并消息 → `getCacheStrategy(providerType)` 打 `cache_control` 断点 → `zoneBreakdown.total` 作为本轮 token 预算依据。超阈值则由 `CompressorOrchestrator.compress()` 分层（10%/20%/70%）做 LLM 摘要 + 规则裁剪，写回 `conversation.jsonl`。

**段顺序真源**：`~/.agent/context-manifest.json`（存在即**整体覆盖** `manifest-defaults.ts`，不做 merge）。本机该文件存在，且与代码默认结构**显著不同**：zone1 只剩 `persona_soul` + `attention`；`tool_rules / tool_bundles / skills / agents / mcp / memory` 全部搬进 **zone2**；zone5 塞了 11 段（`tool_bundle_expand / mode_injection / channel_context / flow_injection / session_mcp / session_tools / orchestrator_hint / scratchpad / session_scratchpad / timestamp / user_input`）。**"代码默认没问题是"不代表本机生效**——本报告所有涉及段顺序的结论都以本机 manifest 为准。

---

## 2. 发现清单（按严重度）

### [P0-1] 压缩后 `historyTransform` 用压缩前的全量存档覆盖压缩结果 —— 已压缩历史被整段复活

- 位置：`src/orchestrator/stages/context.ts:407,418`；`src/orchestrator/loop-cluster.ts:181-197`
- 现象：压缩后"重新 compose"那一遍仍然传 `historyTransform`，而该 transform 忽略入参、直接返回 `conversation_full.jsonl` 的切片。
- 证据：
```ts
// loop-cluster.ts:181-197
const fullMsgs = await conversationStore.readFull(sessionDir);   // 压缩**不**改这个文件
const recentMsgs = fullMsgs.slice(-recentCount);                 // recentCount = 10
const keptOlder = olderMsgs.filter((m) => m._cluster_id && targetClusterIds.has(m._cluster_id));
const filteredFull = [...keptOlder, ...recentMsgs];
return (_msgs: Message[]): Message[] => {
  if (filteredFull.length === 0) return _msgs;
  if (filteredFull.length > _msgs.length * 3) return _msgs;      // 唯一护栏
  return filteredFull;                                            // 直接丢弃入参
};
```
```ts
// stages/context.ts:407-418 —— 压缩写回后的重 compose（与 :271 那次只差 history 字段）
history: compressedHistoryWithoutLastUser,
...
historyTransform,
```
- 触发条件（三条同时满足）：① `conversation_full.jsonl > 5MB` 且有匹配当前意图的簇；② 触发一次压缩；③ `filteredFull ≤ compressedHistory.length × 3`（例：210 条 vs 压缩后 80 条 ⇒ 210 ≤ 240，命中）。
- 影响：压缩"成功"（`store.replace` + 写 summary + `compact_count+1`），但发给模型的历史仍是压缩前全量 ⇒ 压缩形同虚设 ⇒ 下一轮仍顶阈值、反复压缩（`needsAggressiveCompress` 反复置位，token 成本与延迟双高）；且每轮前缀被重排一次 ⇒ **前缀缓存全废**，正对应"长会话命中率莫名掉到 0"；更长会话直接超窗 → 上游 400 / `Model is unavailable`。
- 为什么测试没抓住：`loop-cluster.test.ts` 只单测过滤函数本身；`cache-stability.test.ts` 根本没设 `historyTransform`。
- 建议：`historyTransform` 契约改为"只在入参 `_msgs` 内筛选"。最小修法：`filteredFull` 与 `_msgs` 求交（按内容 hash），交集为空则返回 `_msgs`。
- 缺的用例：`fullHistory` 200 条 + 压缩后 80 条 + transform 返回 210 条 ⇒ 断言 compose 出的 `history` 段 ≤ 80 条。
- 置信度：**已证实**（代码路径与语义对得上）；触发频率需 `cache-trace.jsonl` 量化。

### [P1-1] 段存在性抖动：`if (!content) continue` 让"异步就绪"的段整段消失，其后字节整体前移

- 位置：`composer.ts:492`（`if (!content) continue;`）、`:447`（history 段匹配）、`manifest-defaults.ts:83-87`
```ts
// composer.ts:479-492
const content = await resolveSection(sec, ctx);
// ⚠️ 空段是**整段丢弃**，不是留空占位 ⇒ 它后面所有段的字节位置整体前移一位
if (!content) continue;
```
- 已承认的代价（`:480-491` 自述）：重启后首轮 `mcp` 段为空 ⇒ 28 token 段消失 ⇒ 其后 18.9 万 token 全 miss，该轮命中率 ~1.2%。
- **注释低估了问题**：本机 manifest 的 zone2 有 6 段（`tool_rules/tool_bundles/skills/agents/mcp/memory`），**全部排在 zone3 history 之前**。任意一段某轮变空（MCP 重连、`memory.md` 被清、bundle 切换后 `tool_bundles` 短暂为空、`skill-*` 注册表在热重载窗口内为空），其后 history 全部重算。不是"重启赔一轮"，而是**任何一段的瞬时为空都赔一整轮**。
- 叠加效应：zone1 只有 2 段（`persona_soul` + `attention`），而 `attention` 走 `resolveStatic` 的 `catch {}`（见 P1-2）——一旦 `attention.md` 读失败，zone1 从 2 段掉到 1 段 ⇒ zone2+zone3 前缀全废，且**无任何日志**。
- 建议：对已知异步就绪的段（`runtime:mcp` / `runtime:skills` / `runtime:agents` / `runtime:memory`）输出**稳定占位符**（如 `(mcp 工具索引暂不可用)`），占位字节稳定则缓存仍命中，只是内容陈旧一轮。
- 置信度：已证实（代码即契约）；抖动频率待量化。

### [P1-2] `resolveStatic` / `resolveTemplate` 的 `catch {}` 把"提示词加载失败"变成"静默缺段"

- 位置：`section-resolver.ts:134-138`、`:156-160`、`:122-124`
```ts
try { return loadPrompt(sec.source.replace(/^prompts\//, '')); }
catch { return undefined; }          // ← 无日志、无计数
```
- 影响：`tool_rules` 在本机是 **zone2 priority 0 = zone2 第一段**；一旦加载失败，等同于把"工具使用规范"从系统提示里拿掉——模型不会报错，只会开始乱用工具。同时叠加 P1-1 打爆缓存。典型"错误被吞 + 契约不一致"。
- 建议：至少 `logger.warn('section.resolve.failed', {name, source, error})`；`tool_rules` / `persona_soul` 这类硬依赖段失败应在启动时 fail-fast，而不是每轮静默降级。
- 置信度：已证实（代码）；当前本机对应文件存在，未实际触发。

### [P1-3] token 分母分叉：composer 的 `windowBudget` 只在构造时取值，之后**永不更新**

- 位置：`composer.ts:192-201`；`gateway/context-chain-contributions.ts:42`；`orchestrator/loop.ts:2961-2974`
```ts
// composer.ts —— 只读字段，无 setter
private readonly windowBudget: number;
constructor(maxContextTokens: number = 200000) { this.windowBudget = maxContextTokens; }

// loop.ts:2965-2971 —— 每轮同步了三处，唯独没有 composer
this.maxContextTokens = liveMaxContext;
this.stageServices.set('maxContextTokens', liveMaxContext);
this.compressor.setMaxContextTokens(liveMaxContext);
```
- 影响：`/context <tokens>` 改窗口、切模型、fallback 改写 `session.maxContext` 之后，`composer.maxContextTokens` 仍是启动值。唯一消费者是 delegate 子 loop（`agents/delegate-tool.ts:268`）——**子 Agent 按旧窗口规划预算，父子窗口不一致**。当前主链路没有别的消费者，所以是"潜在分母"而非"当前错账"；但注释明写它是"delegate 装配方据此给子 loop 配同值"的依据，一旦有人拿它做预算立刻变成第三个分母。
- 顺带：`effectiveMaxContext = configCenter.get('session.maxContext') ?? maxContext`（`config-wiring.ts:74`），而 `session.maxContext` 默认 200000（`runtime/defaults.ts:49`）**永远存在** ⇒ `?? maxContext` 是死分支，构造期恒为 200000；"跟随模型窗口"只发生在 `bootstrap-wiring.ts:63-68` 的兜底里。
- 建议：`windowBudget` 改为 getter 读注入的 `() => number`，或让 loop 每轮同步时一并 `composer.setMaxContextTokens()`。
- 置信度：已证实（代码）；影响面为 delegate 路径。

### [P1-4] `resolveTemplate` 变量替换无转义，`{{toolNames}}` 直接拼**工具名**进提示词

- 位置：`section-resolver.ts:143-161`；`prompts/loader.ts:117-119`
```ts
if (v === 'toolNames') vars.toolNames = ctx.tools.map(t => t.name).join(', ') || '(无)';
// renderPrompt: template.replace(/\{\{(\w+)\}\}/g, (m,k) => vars[k] ?? m)  ← 原样替换，无转义
```
- 影响：`ctx.tools` 来自 `toolRegistry.getToolDefinitions()`，工具名可由 **MCP server / 插件**注册（外部可控）。`template` 段落在前缀区 —— 一个恶意或误配的工具名可以直接往 system prompt 注入指令，且**逐轮稳定存在**（缓存友好 ⇒ 长期生效）。
- 当前可利用性低：`manifest-defaults.ts` 与本机 manifest **都没有** `type: 'template'` 的段，属"能力在、无人用"的潜伏面。
- 建议：`toolNames` 只保留 `/^[A-Za-z0-9_.:-]+$/`，不合法替换为 `[invalid-name]`；`renderPrompt` 对每个 var 值加长度上限。
- 置信度：已证实（代码）；可利用性"疑似"（需存在 template 段）。

### [P1-5] 压缩的 `truncateLargeToolCalls` 会把 `tool_use.input` 换成摘要，历史语义失真

- 位置：`compressor.ts:285-315`（`truncateLargeToolCalls`）、`:796-806`（重组后进入 `liveMessages`）
```ts
const newItem: ToolUseContent = {
  type: 'tool_use', id: item.id, name: item.name,
  input: { _summarized: true, summary } as unknown as Record<string, unknown>,
};
```
- 影响：配对没断（`id` 保留），但历史里会留下"assistant 调了 `write`、参数却是摘要"的失配消息。模型据此重放/修补时参数是错的 ⇒ 修复类任务表现异常。触发门槛：单条 tool_call JSON > 2000 字符（`write`/`edit` 很常见）。
- 建议：至少保留 `file_path` 原值；或在摘要里显式标注"参数已压缩，不可据此重放"。
- 置信度：已证实（代码）。

### [P1-6] 孤立 `tool_result` 降级为文本时截 8000 字符即丢弃，**无引用可找回**

- 位置：`compressor.ts:1134-1138`，对比 `ToolOutputTrimmer.saveToCache()`（`:322-331`）
- 影响：`saveToCache` 路径会把原文落盘并给出 `用 read 找回` 路径；降级路径**不可恢复**。而长任务里"最旧、最不可重建"的那批消息，恰好走降级路径。
- 建议：降级前也走一次 `saveToCache`（或写进 `compressedMessages._compressed`），把找回路径写进占位文本。
- 置信度：已证实（代码）。

### [P1-7] `CompanionRouter` 的实例状态是"每会话语义"，但实例是进程级单例

- 位置：`router.ts:404-415`（`activeCompanionName` / `_timestampIsNarration` / `_pureNarrationTurn` / `ephemeralInput` 全是实例字段）、`profiles.ts:70-71`（模块加载即 `registerRouter(new CompanionRouter())`）
- 影响：TUI 与 WebUI 在同一进程内共享同一个 CompanionRouter 时，一个会话的 `transformUserInput` 会翻转另一个会话的 `_pureNarrationTurn`，进而改变 `beforeSection('timestamp')` 的返回值 ⇒ Zone 5 段的**存在性**抖动（回到 P1-1）。代码注释声称"其他渠道经 `getRouterForChannel` 拿到各自的 Router"（`router.ts:523`），但**全仓无此函数**（grep 仅命中该注释本身）。
- 建议：把每会话状态收进 `Map<sessionDir, State>`（`NormalRouter._lastTimestampInjectAt` 已是这个模式，可照抄）；或修正注释。
- 置信度：已证实（代码 + grep）；是否为多进程部署取决于 runtime，需人判断。

### [P1-8] 摘要 LLM 返回空串时，`layer3` 已被丢弃但摘要不落盘

- 位置：`compressor.ts:563-574`（`summarize` 无空校验）、`:764-779`（`compressedMessages` 用 `md5('')` 当 `summary_hash`）
```ts
let summaryText = '';
for await (const event of stream) { if (event.type === 'TEXT') summaryText += event.content; }
return summaryText;                              // ← 可能返回 ''
```
- 影响：模型正常结束但没吐字 / 只吐 thinking ⇒ `summary=''`。`if (compressionResult.summary)` 为假 ⇒ `summaryStore.save` 跳过；但 `liveMessages` 已按 `summaryOk=true` 重组，`layer3` 被替换掉 ⇒ **那批历史永久消失且没有摘要替代**。这是"静默丢关键状态"的最短路径。
- 建议：`summarize()` 末尾 `if (!summaryText.trim()) throw new Error('empty summary')`，让 `catch` 分支走规则裁剪降级。
- 置信度：已证实（代码路径）；触发需模型返回空文本，概率未知。

---

## 3. 结构性意见

1. **"段的存在性"被当成内容的一部分，但没有任何机制保证它稳定。** composer 契约是"内容为空 ⇒ 整段消失"，而等内容的一大半是异步/外部就绪的（MCP、memory、bundle、skill/agent 注册表）。前缀缓存的硬约束与这条契约直接冲突。根治只有两条路：挪段（把 `runtime:*` 全部放到 history 之后——代价是模型看到的顺序变了），或给这些段固定占位符。代码注释已把账算清（"根治可降 60 倍代价但会改变模型看到的位置"），却把决定留给了未来。

2. **本机 manifest 与代码默认已严重分叉，且没有任何对账机制。** loader 是"整体覆盖"语义，`manifest-defaults.ts` 的所有结构改进（zone 合并、段顺序、优先级调整）对本机**一律不生效**。本机那份 `_note` 是手写长文本，写着"每次改代码默认都必须回来同步这一份"——一致性靠人的记忆维持，而不是代码。建议加 `--check-manifest` 自检：列出"代码默认有、本机没有 / 顺序不同"的段名并告警。

3. **`compressor.ts` 1071 行塞了四类互不相干的职责**：规则裁剪（`ToolOutputTrimmer`）、LLM 摘要（`StructuredSummarizer`）、分层与收敛（`CompressorOrchestrator`）、消息配对修复（`fixGlobalOrphaned*` / `ensureNoConsecutiveUserMessages`）。后者是纯消息变换、零共享状态，且**任何重写历史的地方都需要它**，不该只存在于压缩路径的末尾。建议抽成 `context/message-integrity.ts`。

4. **压缩的"失败"语义有三层，互不知情**：`summaryOk=false` 降级为规则裁剪（`:783-806`）、`compress()` 抛错时调用方 `catch` 记 warn（`stages/context.ts:573-575`）、`needsAggressiveCompress` 二次失败后放弃（`:445-454`）。三层都不改变"历史已被改写"这一事实，但只有最外层给用户提示；且调用方拿到 `null` 后直接清空 `pendingCompression`，不再确认 `store.replace` 是否发生。

5. **`cache-strategy.ts` 是"看起来精巧"的典型。** 226 行、一个接口 + 三个实现 + 注册表，实际生效路径只有 Anthropic 的 `computeMarkers` 一个分支；Gemini 的显式路径是 TODO（`:146`），`zonesToPreCreate` 全仓无调用者。本机在用的 auto-prefix 类 provider 上，整个文件是 no-op。不是错，但维护成本和它能带来的收益不成比例。

6. **`splitByTokenRatio` 的分层是"按 token 累加切段"，不识别消息边界语义**：切点可能落在 assistant(tool_calls) 与 tool_result 之间，依赖后面的 `fixOrphanedToolResults` 兜底。兜底本身写得不错（降级为文本而非删除），但这是"先制造问题再修"，且修法会改写消息内容 ⇒ 每次压缩都必然改变历史字节 ⇒ 压缩轮必然缓存 miss。这个代价可以接受，但应显式记入 `cache-trace`（现在只记了 `compressCount`，没有"本轮因配对修复改写了几条"）。

---

## 4. 明确的"不是问题"（查过并确认合理）

- **`withTimeAnchor` 只作用于 history 消息**（`composer.ts:457`），不会把时间戳塞进 history 之前的段；`resolveRuntime('runtime:timestamp')` 在 zone5（历史之后），即便每轮变也只污染尾部。✓
- **`timestamp` 排在 `scratchpad` 之后**（`manifest-defaults.ts` priority 9 vs 6），符合"稳定在前、易变在后"。✓
- **`ensureNoConsecutiveUserMessages` 插空 assistant**（`content: {type:'text', text:''}`）：OpenAI 协议合法，不是 bug。✓
- **`parseLocalTimestamp` 用 `new Date(y, m-1, d, h, min)` 而非 `Date.parse`**：规避时区歧义。✓
- **`compressor.compress()` 用局部 `effectiveBudget` 而非实例字段**：C-01 的并发覆盖已修好。✓
- **`loadPrompt` 的缓存键是 name 而非路径**：在"外部整体优先"语义下自洽，`skipCache` 给了热更新出口。✓
- **`applyMarkers` / `clearMarkers` 都跳过 assistant**：二者一致（只是注释 `:575` 措辞不准，见 P2）。✓
- **`isStaleLock` 的"空锁不算陈旧"**（`memory/session-lock.ts:101-108`）：已针对"先 open 后 write"窗口修正，mtime 兜底正确。（本域外，交叉确认）

---

## 5. 未覆盖 / 需人判断

1. **`stages/context.ts:366-380` 的 `await pendingCompression`**：后台压缩返回 `null`（`.catch(() => null)`）时，`pendingCompression` 被清空但没有任何写回，而 `:468` 已把 `needsCompression` 置 false ⇒ 本轮不再触发。下一轮能否重试完全取决于 `currentTokens > threshold` 的重新判定；若此时 `zoneBreakdown.total` 因别的原因降下来，压缩会被永久跳过。需真实会话复核。
2. **`sectionTraces` 的 `msgHashes` 是全量逐条 md5**（`composer.ts:472`），且**始终启用**、每轮写入 `cache-trace.jsonl`。10 万 token 历史上是 O(n) 次 md5 + O(n) 行 JSON —— 文件体积随会话长度平方增长。建议给 `msgHashes` 加上限（如首 64 + 尾 16），或只在检测到 hash 变化时才落全量。
3. **`channel_context` 段**（本机 zone5 priority 3）内容含 `session: ${sid.slice(0,20)}...`。同会话内稳定 ✓，但 fork 出的新会话 ID 前 20 字符是否相同取决于 `generateSessionId` 格式，未验证——若相同则 fork 后旧会话的 `channel_context` 缓存块会被新会话误命中（内容相同则无害，内容不同则失真）。
4. **`manifest-loader.ts:112-114` 的 `else { throw err }`**：`version !== 1` 或 zone 字段校验失败都会**直接抛出**，而调用点是 `composeCore` 第一行 ⇒ 整个上下文组装失败，而不是"回退默认布局继续跑"。与 `SyntaxError` 分支（备份 + 用默认值继续）的处理策略不一致。建议统一为"备份 + 内存默认 + 显式告警"。
5. **`prompts/loader.ts:81-104` 的递归兜底按文件名匹配**：`loadPrompt('debug')` 找不到根级 `debug.md` 时会递归命中 `skills/debug.md` 或 `flows/.../debug.md`。本机 `~/.agent/prompts/` 下确有同名文件（`summary.md`、`skills/code-review.md`、`agents/code-reviewer.md`），目前靠名字不完全相同侥幸不撞。建议把递归限制在已知子目录（`persona/ tools/ flows/ skills/ agents/ attention/`）。
6. **`ToolOutputTrimmer.saveToCache` 是 fire-and-forget 且无上限**（`:322-331`）：① 占位文本立刻告诉模型"用 read 找回"，但磁盘写入不保证已完成，紧接着的 `read` 有概率 ENOENT；② `~/.agent/cache/tool-results/` 无清理、无大小上限。建议 await + 加 `maxAge`/`maxFiles`。
