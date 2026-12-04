# 网关入口与协议契约（域 D1）审查报告

范围：`src/gateway/cli.ts`(1753) / `tui.ts`(2605) / `agent-assembly.ts`(989) /
`src/ui-protocol/index.ts` + `domains/*.ts`(26 域) / `hot-reload/manager.ts` + `watcherSpecs`。
取证辅助：`gateway/server.ts`、`gateway/arch-assembly.ts`、`gateway/assembly-runner.ts`、
`channels/builtin/http-webhook.ts`、`channels/builtin/ui-protocol-session.ts`、`ui-protocol/server.ts`、
`ui-protocol/transport/ws.ts`、`ui-protocol/adapter.ts`、`runtime/defaults.ts`、`runtime/config-schema.ts`、
`gateway/runtime-contributions.ts`、`supervisor/shutdown.ts`、`orchestrator/loop.ts`、`loop-registry.ts`、
`lifecycle/global-registry.ts`、`lifecycle/manager.ts`、`mcp/system.ts`、`webui/app.js`。

方法：outline 建图 → grep 定向取样 → 只对命中处深读。**仅读，未改任何源码。**

---

## 0. 速览

| 维度 | 结论 |
|---|---|
| 启动/关闭 | 三套信号处理并存；serve 模式没有 supervisor，靠 reaper 只兜子进程、兜不住落盘（P1-1）；`/exit` 与自然退出两条清理序列漏项不同（P1-2） |
| 装配 | 白名单是代码常量，**用户配置绕不过**（好）；失败回落到位（好）；但**同点覆盖无历史、热替换无回滚**（P1-3） |
| 协议契约 | 前端 97 个 `client.request` 方法全部命中 `UI_METHOD`，**零漂移**；事件名仅 `tts.model_progress` 后端发前端不收 |
| 鉴权 | 默认 127.0.0.1 + 对外无钥匙拒绝启动（好）；常量时间比较（好）；**WS 不校验 Origin**（P0-1）；`--no-auth` 面比名称大（见 §4） |
| 热加载 | 四处声明（specs/透传/defaults/schema）**当前一致**；但漏一处**静默**、`start()` fire-and-forget、`getStatus()` 谎报（P0-2） |
| 背压 | **零上限**：`send` 不看 `bufferedAmount`，`handleMessage` 无并发门，前端 `pending` 无超时（P1-4 / P1-5） |

---

## 1. 发现清单

### [P0-1] WebSocket 升级不校验 `Origin`：任意网页可驱动本机 agent

- 位置：`src/channels/builtin/http-webhook.ts:612-633`
- 现象：`/ui` `/tui` `/desktop` 的 upgrade 只校验 Bearer / `?token=`，**全文没有 `request.headers.origin` 的判断**。
  浏览器 WebSocket **不受同源策略约束**——只要服务端不校验 Origin，任何站点都能开一条到
  `ws://127.0.0.1:<port>/ui` 的连接。`?token=` 又是被鼓励的用法（`:224-226` 注释、`preview.rawUrl`
  签发时内嵌 token `:955-957`），token 会进浏览器历史 / Referer。
- 证据：
  ```ts
  // http-webhook.ts:617
  if (wsPath === '/tui' || wsPath === '/desktop' || wsPath === '/ui') {
    if (!noAuth) {
      if (!apiKey) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
      if (!checkWsAuth(request, apiKey)) { socket.write('HTTP/1.1 401 ...'); socket.destroy(); return; }
    }
  }   // ← 校验链到此结束，无 Origin / Host 比对
  ```
  `checkWsAuth`（`:217-230`）只有 header 与 query 两路，无 Origin 分支。
- 影响：恶意页面（或局域网内 DNS rebinding）可借用户浏览器连上本机后端，调 `message.chat`
  让模型执行工具链。危险工具已被 `CollectHandler.onPermissionRequest` fail-closed（`:263-270`），
  但**非危险工具**（read/write 工作区、`preview.read` 全工作区、bash 的非危险白名单）仍然可达。
- 建议：upgrade 时要求 `Origin` 的 host 等于 `Host` 头（`corsOrigin` 已配置时按它白名单）；
  不一致直接 403。`--no-auth` 也应保留 Origin 校验（no-auth 是"不要钥匙"，不是"不要浏览器边界"）。
- 置信度：已证实（代码里无 Origin 判断）。验证：本机起 `webui`，从另一个源（如 `http://127.0.0.1:9999`
  或 http://evil.test 指向 127.0.0.1）开 `new WebSocket('ws://127.0.0.1:3100/ui')`，看是否收到 `ui.connected`。

### [P0-2] 热加载 `start()` fire-and-forget + 漏声明静默：配置看起来开了、实际永不触发

- 位置：`src/hot-reload/manager.ts:231-252`（判据 `:234`，`started=true` 在 `:250`）
- 现象：三条静默路径叠在一起：
  1. `spec.flag` 在 `configCenter` 取到 `undefined` → `!undefined === true` → `continue`，**无日志**。
     注释 `:192-196` 自己写明这是踩过的坑（"defaults 漏声明 ⇒ 冷启动正常、热更永不触发"）。
  2. `spec.load()` reject（watcher 文件被删/语法错）→ `logger.warn`，但 `started` 仍置 true。
  3. `build()` 返回 `null`（依赖未装配，如 `channelRegistry`）→ `:242 return`，**无日志**。
  且整个过程不 await，`this.started = true`（`:250`）与 `"Hot reload watchers registered"`（`:251`）
  都在任何 watcher 真正注册之前就执行了。
- 证据：
  ```ts
  // manager.ts:234
  if (spec.flag && !this.deps.configCenter.get<boolean>(spec.flag)) { continue; }
  // manager.ts:238-247
  spec.load().then((mod) => {
      const args = spec.build(this.deps, debounceMs);
      if (args === null) return;          // ← 静默跳过
      this.registerWatcher(mod.watch, ...args);
    }).catch((err) => this.logger.warn('Failed to load watcher', ...));
  this.started = true;                    // ← 注册还没完成
  ```
- 三处（实为四处）一致性核对，逐条比对：

  | watcher flag | `manager.ts` specs | `runtime-contributions` 透传 | `defaults.ts` | `config-schema.ts` |
  |---|---|---|---|---|
  | `watchMcp` | ✅:89 | n/a（用 mcpSystem） | ✅:257 | ✅ |
  | `watchPlugins` | ✅:94 | n/a（pluginManager） | ✅:258 | ✅ |
  | `watchPrompts` | ✅:99 | n/a | ✅:259 | ✅ |
  | `watchAgents` | ✅:104 | n/a | ✅:260 | ✅ |
  | `watchConfig` | ✅:109 | n/a | ✅:261 | ✅ |
  | `watchTools` | ✅:114 | n/a | ✅:262 | ✅ |
  | `watchSkills` | ✅:119 | n/a | ✅:263 | ✅ |
  | `watchCommands` | ✅:142 | n/a | ✅:266 | ✅ |
  | `watchProviders`（+channel 共用） | ✅:147 / ✅:204 | `channelRegistry` ✅:39 | ✅:264 | ✅ |
  | `watchModelCatalog` | ✅:152 | `modelCatalog` ✅:79 | ✅:265 | ✅ |
  | `watchContextManifest` | ✅:168 | n/a | ✅:267 | ✅ |
  | `watchBundles` | ✅:173 | n/a（bundleRegistry 自产） | ✅:268 | ✅ |
  | `watchExtensionRegistry` | ✅:180 | `extensionRegistry`+`manifestAccess` ✅:85-86 | ✅:269 | ✅:390 |
  | `watchToolLinks` | ✅:197 | `toolLinksAccess` ✅:87 | ✅:270 | ✅:392 |

  **当前没有漂移**；但注释里写的"三处一起动"已经不准（`config-schema.ts` 是第四处）。
- 影响：新增 watcher 忘了 defaults 的默认值 → 用户看到 `hotReload.enabled: true`，却永远不热更，
  且日志一条异常都没有；`getStatus()` 还会报告 `started: true, watcherCount: 0`（`supervisor.status` 读它）。
- 建议：`start()` 返回 `Promise<void>` 让调用方 await；`args === null` 与 `flag 缺失` 都要
  `logger.warn({ watcher, reason })`；`getStatus()` 分开报 `registered / expected`。
- 置信度：已证实（代码路径）。可加测试：临时从 `defaults.hotReload` 删 `watchTools`，
  断言 `start()` 后 `watcherCount < 14`（当前实现静默通过）。

### [P1-1] serve 模式的关闭只停渠道：无 supervisor、无 flush，且与 `/exit` 是两套序列

- 位置：`src/gateway/cli.ts:373-379`；对照 `src/gateway/server.ts:47-210`（`startServer` 不建 supervisor）；
  `src/gateway/factory.ts:29-34`（`supervisor` 是可选第二参，serve 的 `agentFactory` 没传）
- 现象：
  1. `runServer` 的 `shutdown` 只 `await manager.stopAll()` 然后 `process.exit(0)`。
  2. serve 路径全程没有 `LifecycleSupervisor`：`installSignalHandlers` 全仓只有
     `cli.ts:1494`（executeAction）与 `tui.ts:155` 两处调用。
  3. 兜底**部分存在**：`ProcessManager` 构造时自挂 reaper（`lifecycle/manager.ts:53-54`
     → `global-registry.ts:59-60` 挂 `beforeExit`+`exit`），所以 MCP / 本地模型子进程
     在 `process.exit` 的同步 `exit` 回调里会被 `forceKillAll`。**但**：
     - `exit` 回调是同步的，杀进程树走 `killProcessTreeSync`；`SIGKILL` 之外的优雅退出
       （发给子进程的 stdin `q`、waiter 收尾）全部被跳过。
     - **落盘不在 reaper 射程**：`process.exit(0)` 不等待 pending 的 `fs.WriteStream` 写完，
       conversation/events jsonl 的尾段可能被截断。
  4. TUI 的第二条退出路径 `/exit`（`tui.ts:2132-2140`）与自然退出
     （`tui.ts:2808-2817`）清理项不同：前者漏了 `for (const cleanup of cleanupFns)`，
     后者补上了；后者还多了 `process.stderr.write` 还原与 `logStream.end()`。
- 证据：
  ```ts
  // cli.ts:373
  const shutdown = async () => {
    console.log('\nShutting down...');
    await manager.stopAll();
    process.exit(0);                 // ← 不等 flush、不杀优雅
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  ```
  ```ts
  // tui.ts:2132  /exit 路径
  await channelManager.stopAll();
  await supervisor.shutdownAll();
  tui.stop();
  process.exit(0);                   // ← 没有 cleanupFns
  // tui.ts:2808  自然退出路径
  tui.stop();
  await channelManager.stopAll();
  for (const cleanup of cleanupFns) cleanup();
  await supervisor.shutdownAll();
  ...
  logStream.end();                   // ← 未 await
  ```
  且 `/exit` 里 `supervisor.shutdownAll()` 之后紧跟 `process.exit(0)`，`shutdownAll()` 内部
  `await Promise.all(results)`（`shutdown.ts:299`）是异步的，若某个 manager 的 stop 卡住，
  10s 兜底定时器（`shutdown.ts:323-326`）**因为 `process.exit` 已执行而永远不会触发**——
  这里的兜底形同虚设。
  另：`cli.ts:378` 与 `cli.ts:1494` 的 `supervisor.installSignalHandlers()` 在 executeAction 路径
  也会装 SIGINT；serve 路径不会，两者不冲突，但**同一进程装两套 SIGINT 处理**的模式很容易
  在以后改出一处 `process.exit` 抢跑（`stopAll` 无幂等保护，`manager.ts:253-258` 每次都会重新遍历）。
- 影响：serve 被 Ctrl+C 时，子进程能杀掉但不优雅；jsonl 尾段可能丢；TUI `/exit` 漏插件钩子清理。
- 建议：抽一个 `shutdownOnce()` 统一序列（`tui.stop → channelManager.stopAll → cleanupFns →
  supervisor.shutdownAll → flush logs → 自然退出`），三处调用点共用；serve 也建 supervisor 并注册 MCP；
  `exit` 改为 `process.exitCode = 0` + 让事件循环自然排空（必要时 5s 硬超时）。
- 置信度：已证实（三处序列与 reaper 覆盖范围均静态确认）。落盘截断可实测：跑一个长回合
  Ctrl+C 后比对 `conversation.jsonl` 末行是否完整。

### [P1-2] TUI 日志流 `end()` 未 await + `process.exit` 抢跑

- 位置：`src/gateway/tui.ts:2814-2817`
- 现象：`logStream.end()`（文件写流）在函数返回后异步 flush，随后 `runTui` 返回 → `cli.ts`
  的 `finally` 继续 → 最终事件循环排空。单看这条路径**不会**截断（没有紧跟 `process.exit`）。
  但 `/exit` 路径（`:2132`）在 `logStream.end()` **之前**就 `process.exit(0)`，
  于是 TUI 日志尾部在 `/exit` 时必然丢失。
- 证据：见 P1-1 的两段摘录。
- 建议：`await new Promise<void>((r) => logStream.end(() => r()))`，与 P1-1 的 `shutdownOnce` 合并。
- 置信度：已证实（`/exit` 路径）。

### [P1-3] 扩展点替换无回滚；`record()` 单条覆盖，热替换留"半新半旧"

- 位置：`src/gateway/arch-assembly.ts:272-311`、`:359-375`；`src/supervisor/extension-registry.ts:580-582`
- 现象：`applyReplacementByKind` 顺序是 `import → validate → register`。`register` 内部可能
  已经改过运行时（`composer.registerSource` 同名即覆盖内置源，`:370`），抛错后 `fail()`
  只写一条 `effective:false` 记录，**不把上一次的实现装回去**。`record()` 是
  `entries.set(point, entry)`，同点后写覆盖前写，历史（含 `replacedFrom`）直接丢失。
- 证据：
  ```ts
  // arch-assembly.ts:368-372（source 面）
  register: async (decl, exported) => {
    if (!deps.composer) throw new Error('context composer unavailable (source surface not ready)');
    deps.composer.registerSource(exported as ContextSource);   // ← 已生效
    const replacedFrom = getReplaceablePoint(decl.point)?.defaultImpl ?? 'builtin';
    return { replacedFrom };
  }
  ```
  ```ts
  // extension-registry.ts:580
  record(entry: ExtensionEntry): void { this.entries.set(entry.point, entry); }
  ```
- 影响：热重载 `extension-registry.json` 后新模块导入失败时，运行时状态取决于
  `registerSource` 之后有没有被回装——目前没有。表现为"改崩了但页面还显示 effective=false，
  行为却是坏的"（半新半旧）。
- 建议：`register` 前快照现有实现（`getReplaceablePoint(point).defaultImpl` + 运行时 getter），
  catch 里显式回装；`record` 增加 `history[]` 或保留 `replacedFrom` 不被覆写。
- 置信度：已证实（代码路径）。要坐实"半新半旧"需在 watcher 里连续换两次根，本次未跑。

### [P1-4] 无背压：`send` 不看 `bufferedAmount`，`dispatch` 无并发上限

- 位置：`src/ui-protocol/transport/ws.ts:113-121`；`src/ui-protocol/server.ts:146-153`
- 现象：`send()` 只判 `readyState`，不看 `ws.bufferedAmount`。后端逐 token 推
  `message.text` / `message.thinking`，长回答数 MB；客户端慢或只连不收时 `ws` 内部 buffer
  无界增长。`attach()` 对每条入站消息 `handleMessage(...).catch(...)` **并行**启动，无信号量：
  一个客户端连发 N 个 `preview.read` 就是 N 个并发 `fs` 读。
- 证据：
  ```ts
  // ws.ts:113
  send(message: UiMessage): void {
    if (this._closed || this.ws.readyState !== WebSocket.OPEN) return;
    try { this.ws.send(JSON.stringify(message)); } catch { this.cleanup(); }
  }
  ```
  ```ts
  // server.ts:146
  adapter.onMessage((msg) => { this.handleMessage(adapter, msg).catch(...); });
  ```
  `http-webhook.ts` 的 `new WebSocketServer({ noServer: true })`（`:608-610`）也未设 `maxPayload`。
- 影响：内存无界增长（OOM 风险）+ 主线程被并发 handler 争抢。
- 建议：`send` 前判 `bufferedAmount > 4MB` → 丢事件或断开；`dispatch` 加每 adapter 在飞计数上限
  （超出回 `ERR_BUSY`）；`WebSocketServer` 设 `maxPayload`（当前默认 100MB）。
- 置信度：已证实（无任何上限代码）。

### [P1-5] 前端 `ProtocolClient` 的 pending 无超时、断线不清空

- 位置：`src/webui/app.js:38`、`:101-111`、`:64-74`
- 现象：`request()` 把 `{resolve,reject}` 塞进 `this.pending`，只在收到对应 response 时 `delete`；
  `onclose` 只调度重连，**不 reject、不清空**。重连后旧 id 的响应永不回来。
- 证据：
  ```js
  // app.js:101
  request(method, params) {
    return new Promise((resolve, reject) => {
      ...
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ kind: 'request', id, method, params }));
    });
  }
  // app.js:64
  ws.onclose = () => { this.connected = false; ... };   // 不清 pending
  ```
- 影响：反复断线重连的标签页 `pending` 单调增长；`message.chat` 的 promise 永不 settle
  → `setBusy(false)`（`:1769`）不执行 → 输入框永久 busy。
- 建议：`onclose` 里全量 `reject({code:'DISCONNECTED'})` 并清空；`request` 加 30s 超时。
- 置信度：已证实（静态路径）。

### [P1-6] 协议层 `schemas` 是死扩展点；未知方法错误内容含内部细节

- 位置：`src/ui-protocol/types.ts:81-85`；`server.ts:180-216`
- 现象：`ProtocolMeta` 声明了 `schemas?: Record<string, unknown>`，注释写"保留为扩展点"，
  但 `dispatch` 零校验、`buildMeta()`（`server.ts:99-108`）从不填它。域内 58 处
  `params as {...}` 直接断言，错类型走 `INTERNAL_ERROR` + 原始异常 message。
- 证据：
  ```ts
  // server.ts:208-215
  catch (err) {
    adapter.send(this.errorResponse(id, UiProtocolServer.ERR_INTERNAL, err, { method, domain: domainName }));
  }
  // errorResponse: message = err.message 原文（:256）
  ```
- 影响：前端传错时拿到的是内部异常文本（可能含绝对路径、模块名），既不可编程也不安全。
- 建议：要么实现 `schemas` 并做统一校验，要么从 `ProtocolMeta` 删掉；`errorResponse` 对外只给
  `code` + 通用文案，原始 message 进 debug 日志。
- 置信度：已证实。

---

## 2. 明确的"不是问题"（查过并确认合理）

- **`cli.ts:378` 与 `:1870` 不是重复注册**：`:378` 在 `runServer`（serve 子命令），`:1870` 在
  `runInteractive`（CLI 交互模式），两者互斥路径；且 `:1903` 在 `rl.close` 时
  `removeListener`，不累积。
- **`loop.ts:2331` 的 `process.once('SIGINT')` 每回合注册**：`finally:2853` 有
  `removeListener`，不会泄漏；`once` 语义保证回合内只中断一次。
- **默认监听地址**：`http-webhook.ts:320` `host = '127.0.0.1'`；`:349-362` 对外无钥匙直接
  抛错拒绝启动。fail-closed 正确。
- **token 比较常量时间**：`safeEqualSecret`（`:233-240`）先比长度再 `timingSafeEqual`；
  长度泄漏可接受。
- **装配白名单不可被用户配置绕过**：`REPLACEABLE_POINTS`（`extension-registry.ts:125-…`）是
  代码常量，`getReplaceablePoint` 对未知 id 只走 `kind:*` 通配（`:191-192`），用户配置
  无法新增点、只能替换已声明点。**这是好设计。**
- **替换失败的回落**：`validate` 返回错误串即 `fail()` 跳过，运行时保持上一次实现；
  missing module / bad shape 都不会把内置实现拆掉（`arch-assembly.ts:282-295`）。
- **前端方法名与 `UI_METHOD` 零漂移**：从 `app.js` 抽取的 97 个 `client.request('<d>.<a>')`
  全部存在于 `UI_METHOD`（146 条）。
- **未知域/未知方法兜底**：`server.ts:186-202` 回 `UNKNOWN_DOMAIN` / `UNKNOWN_METHOD`，
  前端 `app.js:94` 能拿到 `error.code`。契约闭合。
- **生命周期方法不可远程调用**：`server.ts:60-71` 的 `methodTables` 快照只收注册时可枚举属性，
  `config.dispose` 之类挂不上去。正确。
- **域工厂无顶层可变状态**：`domains/*.ts` 里没有 `let` / 模块级 `Map`（只有 test 文件有），
  多连接隔离干净。
- **事件名两端对齐**：`UI_EVENT` 27 个值，`app.js` 全部有字符串引用；唯一例外
  `tts.model_progress`（后端发、前端不收），非断链，只是未接 UI。

---

## 3. 结构性意见

1. **关闭序列有三份、内容各不相同**（`cli.ts:373`、`tui.ts:2132`、`tui.ts:2808`）。
   应该收敛到一个 `ShutdownPlan`（组件注册表 + 顺序 + 超时），每处只调一次。
   当前形态下一次加资源（比如新增一个需要 `dispose` 的 manager）要记得改三处。
2. **`--no-auth` 的判定散在三个地方**：HTTP preHandler（`http-webhook.ts:390`）、WS upgrade（`:621`）、
   启动守卫（`:343-362`）。建议合并为一个 `AuthPolicy`，`isAuthorized(req, transport)` 一处判定。
3. **协议版本从未被消费**：`UI_PROTOCOL_VERSION='1.0.0'` 只在 `meta.get` 返回，前端无
   `protocol.meta` 调用。所谓"协议兼容策略"实际上是"前端假设后端全功能"。删一个后端方法
   前端只表现为"点了没反应"，而不是"该功能不可用"。建议前端启动读 `meta.get` 做能力裁剪。
4. **热加载注释与实现已脱节**：`manager.ts:192-196` 写"三处一起动"，实际是四处（含
   `config-schema.ts`）。这种"散文式纪律"应固化成测试：断言 `watcherSpecs` 的每条 flag
   都能在 `defaults.hotReload` 找到非 undefined 值。
5. **`agent-assembly.ts` 的 989 行**：`runXxxContributions` 分批已经做得不错，但 `:965` 之后
   仍有大量内联接线。加入一个装配产物要改的处数：`CreateAgentOptions` + `AgentComponents`
   + 某个 `*-contributions.ts` + `assembly-graph.ts` + 返回对象——5 处，可接受但没有
   集中声明。
6. **`ui-protocol/index.ts` 的文档说"17 个域"**（`:58`），实际注册 26 个（`index.ts` 导入
   24 个工厂 + `meta` 内建 + `automation` 动态注册）。文档注释已过时。

---

## 4. 未覆盖 / 需人判断

- **`--no-auth` 的真实放开面**：它只跳过 HTTP `preHandler`（`:390-392`）与 WS 升级校验（`:621`），
  **不是**"全放开"——`preview.browse/setRoot` 仍受 `isLoopbackRemoteAddress` 限制
  （`preview-service.ts:393-396`），经 LAN 访问时 `remoteAddress` 非回环 → 403。
  这与 `--no-auth` 名称给人的直觉不符，需产品确认是否是有意（我认为是，但应写进 `--help`）。
- **`tui.ts` 只读了安装点、两条退出序列、`/exit` 处理**，2605 行未通读；输入模式（raw mode）
  的恢复由 pi-tui 内部负责，本次未读。
- **`gateway/server.ts:109` 的 `fs.watchFile` 与 `hotReload.watchConfig` 是两条独立配置监听**
  （一条管渠道 `updateConfig`，一条管 `configCenter.load`），是否存在 double-apply 未验证。
- 未跑任何测试；所有结论均为静态证据。
