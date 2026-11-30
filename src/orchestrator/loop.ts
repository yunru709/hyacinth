import type { Provider } from '../provider/interface.js';
import type { ProviderRouter } from '../provider/router.js';
import type { ModelRouter } from '../provider/model-router.js';
import type { ModelRole } from '../provider/model-router.js';
import { ProviderManager } from '../provider/manager.js';
import { getModelInfo } from '../provider/catalog.js';
import { LocalProvider } from '../provider/local.js';
import { LayeredContextComposer } from '../context/composer.js';
import { CompressorOrchestrator, type CompressionResult } from '../context/compressor.js';
import type { ToolExecutor } from '../tools/executor.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ConversationStore } from '../memory/conversation.js';

import type { EventStore } from '../memory/events.js';
import { appendEvent } from '../memory/events.js';
import type { StatsManager } from '../memory/stats.js';
import type { SummaryStore } from '../memory/summary.js';
import type { Message, MessageContent, ToolCall, TextContent, ThinkingContent, ToolUseContent, ToolResultContent, SessionType, ToolDefinition } from '../types.js';
import { LLMOrchestrator } from './planner.js';
import type { Plan } from './plan-store.js';
import type { SkillRegistry } from '../skills/registry.js';
import type { MCPBridge } from '../mcp/bridge.js';
import type { DependencyAnalyzer } from '../dependency/analyzer.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { LifecycleSupervisor } from '../supervisor/shutdown.js';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { UI_EVENT } from '../events.js';
// 渠道能力反查（2026-11-08）：getExitConfig 用它判断「本会话是否持久消息渠道」，
// 从而决定要不要继承全局 auto.json 自主模式（消息渠道 = 人找我说话 = 不继承）。
import { resolveChannelFromSessionId, getChannelCapabilities } from '../session-channel.js';
import { ImageStore, buildUserContentWithMedia, createViewImageTool, createViewMediaTool } from '../multimodal/index.js';
import { createLoopHookBus, type LoopHookBus, type LoopHooks } from './loop-hooks.js';
import { type ToolExecContext } from './loop-tools.js';
import {
  DEFAULT_PERMISSION_PROFILE,
  PERMISSION_PROFILE_LABELS,
  normalizePermissionProfile,
  type PermissionProfile,
} from './permission-profile.js';
import { removeLastRoundFromJsonl, eraseLastToolRoundJsonl, removeTaskTriggerJsonl } from './loop-session.js';
import { maybeCompressCluster, loadClusterIndex, type ClusterDeps, type ClusterIndexEntry } from './loop-cluster.js';
import { toggleProvider, switchProvider, tryCreateProviderFromConfig, subscribeConfig, switchToAutoRoute, getProviderRoutingInfo, setModelSource, getModelSources } from './loop-provider.js';
import { createTurnState, type TurnState, type SessionState, type CacheTurnRecord } from './turn-state.js';
import {
  createGoalState, createGoalExitPolicy, DEFAULT_GOAL_BUDGET,
  GOAL_FORCED_VISIBLE_TOOLS, loadGoalState, saveGoalState,
  type GoalState, type GoalReviewRequest, type GoalReviewResult,
} from './goal.js';
// P1（2026-11-02）：出口从"硬编码 goal 分支"改成"策略链"。
// 见 exit-policy.ts 文件头：goal 只是链上的第一条策略，将来 suspend / end_turn 同形态接入。
import {
  applyExitPolicies, resolveToolVerdict, createEndTurnBlockPolicy,
  type ExitPolicy,
} from './exit-policy.js';
// 出口配置（<sessionDir>/exit.json）：声明本会话允许哪些出口。
// 2026-11-02 P2 后半 —— 文件不存在 ⇒ 不装任何拦截（零回归）。
import { loadExitConfig, isExitAllowed, saveExitConfig, clearExitConfig, type ExitConfig } from './exit-config.js';
import { averageHitRate, formatCacheDisplay } from './cache-rate.js';
// P3（2026-11-02）：挂起条件落盘 —— 没它的话"睡下去"跨不过进程重启。
import { saveSuspendState, clearSuspendState, loadSuspendState } from '../tools/suspend.js';
// P5（2026-11-04）：非定时条件（file / ui_region / process / port / http）走全局 WatchService。
// 注意：这里**不传 owner** —— 传了会被 wakeOwner 再唤醒一次，与我们自己的 run() 撞车。
import { getWatchService, onWatchEvent } from '../watch/service-instance.js';
// P4（2026-11-02）：自主唤醒的预算闸门（静默时段 + 每小时/每日上限）。
// ⚠️ 闸门必须与唤醒同批上线 —— 没有闸门的 tick = 装闹钟不装日历。
import { AutoBudgetCounter, getGlobalAutoBudget, resetGlobalAutoBudget } from './auto-budget.js';
// 全局开关（2026-11-04）：auto 是**进程级**状态，不再只挂在单个会话的 exit.json 里。
import { loadGlobalAuto, saveGlobalAuto } from './auto-global.js';
// 统一调度器（2026-11-04 第三步）：从「每个 loop 一个 setTimeout」改成「进程一个 tick」。
import { scheduleWake, cancelWake } from './auto-supervisor.js';
import { Pipeline, type SlotSpec } from '../kernel/pipeline.js';
import { createKernel, DEFAULT_PIPELINE_SLOTS, type KernelComponents } from './create-kernel.js';
import { StageServiceMap, StageServiceKey, KernelStageContext } from './stage-services.js';
import { createToolService, type ToolService } from './tool-service.js';
import { createClusterService, type ClusterService, type DeepCompressState } from './cluster-service.js';
import { recycleProcessedImages as recycleImagesFromHistory } from './loop-image.js';
import { PluginHost, type HyPlugin } from '../kernel/plugin-host.js';
import type { Disposable } from '../kernel/types.js';
import { createLogger } from '../logging/logger.js';
import type { MachineRegistry } from '../machine/registry.js';
import { isFlowTool } from '../tools/flow.js';
import { HeartbeatScheduler } from '../schedule/scheduler.js';
import { DEFAULT_MAX_CONTEXT_TOKENS } from '../setup/config.js';
import { getDefaultConfig } from '../runtime/defaults.js';
import { mainUserId } from '../provider/user-id.js';
import { getModelContextWindow } from '../setup/model-defaults.js';
import type { SafetyConfig } from '../setup/config.js';
import type { RuntimeConfigCenter } from '../runtime/config-center.js';
import { LoopGuard, isMutating, ToolGuard } from '../repair/loop-guard.js';
import { deriveDangerousTools } from '../tools/side-effect.js';
import { ToolResultBuffer } from '../tools/result-buffer.js';
import { sanitizeToolResult } from '../tools/injection-filter.js';
import { channelKeyOf, getRouterByName } from '../context/profiles.js';
import type { IContextRouter } from '../context/router.js';
import { NormalRouter } from '../context/router.js';
import type { ToolBundleRegistry } from '../tools/bundle-registry.js';
import { GitManager } from '../evolution/git-manager.js';
import { extractTextContent, hasTextContent, hasToolUseContent, formatTimestamp, computeProtectCount } from '../utils/misc.js';
import type { TurnRecorder } from '../rollback/turn-recorder.js';
import * as sessionAllowlist from '../tools/session-allowlist.js';

// ─── Output handler interface ───────────────────────────────────────

/** Decoupled output interface — CLI and TUI implement this */
export interface OutputHandler {
  onText?(content: string): void;
  onThinking?(content: string): void;
  onToolUse?(name: string, inputSummary: string, toolId?: string): void;
  onToolResult?(content: string, isError: boolean, toolId?: string): void;
  onDiff?(toolId: string, filePath: string, diffLines: Array<{ kind: string; text: string }>): void;
  onStatus?(message: string, level: 'info' | 'warn' | 'error'): void;
  onTurnStart?(): void;
  onFlush?(): void;
  /** 用户中断：清理动画和临时状态 */
  onInterrupt?(): void;
  /** Request user permission for dangerous tool execution. Returns 'yes' (once), 'no' (deny), 'always' (tool allowlisted — session-scoped), or 'aor' (all tools unrestricted — session-scoped). Persistent allowlisting goes through the allow_tool tool (global config). */
  onPermissionRequest?(toolName: string, input: Record<string, unknown>): Promise<'yes' | 'no' | 'always' | 'aor'>;
  /** Ask the user structured questions with options. Each question supports multi-select and custom input.
   *  Returns a JSON string mapping question index → selected answers. */
  onAskUser?(questions: AskUserQuestion[]): Promise<string>;
  /** 输出内容（模型的"嘴"）。可选：实现方可用不同样式渲染，
   *  未实现时回退 onText（见 takeSayStatus）。
   *
   *  `meta.kind` 区分两种语义 —— UI 若一律当"交付"渲染，就会把过程插话
   *  （say）也标成交付，而真正的收尾交付（deliver）反而分不出来：
   *    · 'say'     = 过程插话（会朗读、不结束回合）
   *    · 'deliver' = 收尾交付（Markdown 长文、不朗读、置回合结束）
   *  未传 kind 的实现按 'say' 处理（历史实现只有这一种）。 */
  onSay?(content: string, meta?: { kind?: 'say' | 'deliver'; title?: string }): void;
  /** 通用事件通道（陪伴语音等非 message 正文的后端推送；协议层转发给 UI） */
  onEvent?(type: string, payload?: unknown): void;
}

/** A single question for ask_user */
export interface AskUserQuestion {
  question: string;
  header?: string;
  options?: string[];
  multiSelect?: boolean;
  customInput?: boolean;
}

/** Info available to output handlers after each turn */
export interface TurnInfo {
  turnCount: number;
  maxTurns: number;
  tokensUsed: number;
  maxContextTokens: number;
  planStepsTotal?: number;
  planStepsDone?: number;
  sessionId: string;
  compressCount: number;
  /** 缓存命中 tokens（仅 DeepSeek/OpenAI 等支持返回，其他厂商为 undefined） */
  cacheHitTokens?: number;
  /** 缓存未命中 tokens */
  cacheMissTokens?: number;
  /** 当前轮次缓存命中率 (0-100)，不支持的 provider 为 undefined */
  cacheHitRate?: number;
  /** 所有轮次的缓存记录（用于分析缓存稳定性） */
  cacheHistory?: CacheTurnRecord[];
  /**
   * 会话级缓存命中率**平均值**（按 token 量加权，0-100）。
   *
   * 与 `cacheHitRate`（仅最近一轮、噪声大）互补：判断"缓存到底省了多少"应看平均值。
   * 无轮次历史 / 厂商不返回缓存字段时为 undefined。
   */
  cacheHitRateAvg?: number;
  /** 本回合（一次 run）缓存命中率加权均值（0-100）—— 回合结束时给出 */
  cacheHitRateTurnAvg?: number;
  /** 已记录的缓存轮次数（逐轮事件用轻量计数，避免传整个 history） */
  cacheTurnsCount?: number;
  /**
   * 命中率**显示片段**（已格式化，如 `95.2% turn (12t)` / `n/a`）。
   *
   * 口径选择与格式化都在后端完成 —— UI 只做插值渲染，不再自行挑 turn/last/avg 或拼标签。
   */
  cacheDisplay?: string;
  /** 会话累计输入 token 总量（无 usage 字段的 provider 为 undefined） */
  totalInputTokens?: number;
  /** 会话累计输出 token 总量（无 usage 字段的 provider 为 undefined） */
  totalOutputTokens?: number;
}

// ── 半块 Unicode 字符画 ─────────────────────────────────────────────
// 终端字符宽高比约 1:2，用 ▀▄█ 每个字符承载 2 个垂直像素，ANSI 真彩色。
// 返回 { text, width } — width 是视觉列数，供外部对齐。
const RST = '\x1b[0m';
function ansi(r: number, g: number, b: number) { return `\x1b[38;2;${r};${g};${b}m`; }
function ansiBg(r: number, g: number, b: number) { return `\x1b[48;2;${r};${g};${b}m`; }

export async function imageToAscii(imagePath: string, maxWidth = 60): Promise<{ text: string; width: number } | null> {
  let sharp: any;
  try {
    sharp = (await import('sharp')).default;
  } catch { return null; }
  try {
    const image = sharp(imagePath);
    const metadata = await image.metadata();
    const imgWidth = metadata.width || 100;
    const imgHeight = metadata.height || 100;
    const targetWidth = Math.min(maxWidth, imgWidth);
    const targetHeight = Math.max(2, Math.floor(targetWidth * (imgHeight / imgWidth) / 2)) * 2;
    const { data, info } = await image
      .resize(targetWidth, targetHeight, { fit: 'inside' })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const w = info.width, h = info.height;
    const lines: string[] = [];
    for (let y = 0; y < h; y += 2) {
      let line = '';
      for (let x = 0; x < w; x++) {
        const ti = (y * w + x) * 4;
        const bi = ((y + 1) * w + x) * 4;
        const tr = data[ti]!, tg = data[ti + 1]!, tb = data[ti + 2]!, ta = data[ti + 3]!;
        const br = data[bi]!, bg = data[bi + 1]!, bb = data[bi + 2]!, ba = data[bi + 3]!;
        const topOn = (tr + tg + tb) / 3 >= 128 && ta >= 64;
        const botOn = (br + bg + bb) / 3 >= 128 && ba >= 64;
        const idx = (topOn ? 2 : 0) | (botOn ? 1 : 0);
        if (idx === 0) line += ' ';
        else if (idx === 1) line += ansi(br, bg, bb) + '▄' + RST;
        else if (idx === 2) line += ansi(tr, tg, tb) + '▀' + RST;
        else line += ansi(tr, tg, tb) + ansiBg(br, bg, bb) + '▀' + RST;
      }
      lines.push(line);
    }
    return { text: lines.join('\n'), width: w };
  } catch {
    return null;
  }
}

// ─── AgentLoop ───────────────────────────────────────────────────────

/**
 * P1 M3 内置默认管道槽位（与 runtime/defaults.ts 的 kernel.pipeline 骨架一致）。
 * configCenter 注入时优先读配置；未注入（delegate-tool 等路径）时用此默认。
 * 已迁移到 src/orchestrator/create-kernel.ts（DEFAULT_PIPELINE_SLOTS）。
 * 此处保留 re-export 供外部引用。
 */
// re-export from create-kernel for backward compatibility


/**
 * AgentLoop 装配服务表（P6-2：拆两层 —— 服务 / 配置）。
 *
 * P6-2 判据「新增一个内核服务不再改 AgentLoop 签名」：服务一律进本表，
 * 构造签名固定为 `constructor(services: AgentLoopServices, opts?: AgentLoopConfigOptions)`。
 * 新增服务 = 本接口加键 + 装配方（factory / delegate-tool）提供，构造器不感知；
 * 阶段要消费它时再同步到 StageServiceMap（P6-3 整合）。
 *
 * 继承自旧 AgentLoopOptions（P1 遗留项 2a：位置参数 → 具名对象）的服务部分。
 */
export interface AgentLoopServices {
  provider: Provider;
  contextComposer: LayeredContextComposer;
  compressor: CompressorOrchestrator;
  orchestrator: LLMOrchestrator;
  toolExecutor: ToolExecutor;
  toolRegistry: ToolRegistry;
  conversationStore: ConversationStore;
  eventStore: EventStore;
  statsManager: StatsManager;
  summaryStore: SummaryStore;
  outputHandler?: OutputHandler | null;
  skillRegistry?: SkillRegistry;
  mcpBridge?: MCPBridge;
  dependencyAnalyzer?: DependencyAnalyzer;
  agentRegistry?: AgentRegistry;
  flowRegistry?: MachineRegistry;
  providerRouter?: ProviderRouter;
  configCenter?: RuntimeConfigCenter;
  modelRouter?: ModelRouter;
  turnRecorder?: TurnRecorder;
}

/**
 * AgentLoop 装配配置（字面量/策略集合 —— 不服务化，与服务表分离）。
 * loopHooks 属装配时序对象，一并放配置层。
 */
export interface AgentLoopConfigOptions {
  sessionDir: string;
  maxTurns?: number;
  maxContextTokens?: number;
  personaDir?: string;
  dangerousTools?: Set<string>;
  allowlistTools?: Set<string>;
  /**
   * 「已批准可写根」集合（可选）。传入时与工作区围栏共享同一引用，
   * 使「越界写入 → 用户确认 → 放行」闭环成立（2026-10-13 权限统一）。
   */
  approvedWriteRoots?: Set<string>;
  /**
   * 工作区围栏根 + 额外可写根（与装配层传给 applyWorkspaceFence 的**同源**）。
   * 权限层据此提前判定「越界写入」——缺省 ⇒ 不做越界预判，退回纯工具级判定（旧行为）。
   */
  workspaceFenceRoot?: string;
  workspaceFenceExtraRoots?: readonly string[];
  loopHooks?: LoopHookBus;
  /**
   * 循环级验证门信号（plan_execute 预测落空时置位，repair.verification 消费）。
   * 装配层创建并注入同一引用 —— 工具侧写、循环侧读。
   */
  planHandoff?: { pending: string | null };
  /**
   * 外部注入的插件宿主（统一宿主）：传入 PluginManager 的宿主，
   * 使 loop 挂载的内核插件与目录插件共享同一 PluginHost（deps/getService 互通）。
   * 缺省由 createKernel 内部创建。
   */
  pluginHost?: PluginHost<Record<string, unknown>, LoopHooks>;
}

/**
 * AgentLoop — 串联所有模块的完整 Agent 主循环
 *
 * 核心流程：compose -> LLM -> parse -> tool -> compose 的循环
 *
 * 通过 OutputHandler 接口解耦输出：
 * - 传 null → 无输出（静默模式）
 * - 传实现 → 输出到 TUI / CLI / 日志 等任意目标
 */
export class AgentLoop {
  // ── 构造注入依赖（P6-2：服务表 + 配置两层，签名不再逐字段列举） ──
  private provider: Provider;
  private contextComposer: LayeredContextComposer;
  private compressor: CompressorOrchestrator;
  private toolExecutor: ToolExecutor;
  private toolRegistry: ToolRegistry;
  private conversationStore: ConversationStore;
  private eventStore: EventStore;
  private statsManager: StatsManager;
  private sessionDir: string;
  private summaryStore: SummaryStore;
  private maxTurns: number;
  private maxContextTokens: number;
  private skillRegistry?: SkillRegistry;
  private mcpBridge?: MCPBridge;
  private dependencyAnalyzer?: DependencyAnalyzer;
  private personaDir?: string;
  private providerRouter?: ProviderRouter;
  private modelRouter?: ModelRouter;
  private turnRecorder?: TurnRecorder;
  /** 循环级验证门信号：plan_execute 预测落空时置位，迭代结束时按 repair.verification 消费 */
  private planHandoff: { pending: string | null };
  /** 验证证据账本（P1-B）：本轮产生的验证证据数与是否发生修改（turn-end 证据门消费） */
  private turnEvidenceCount = 0;
  private turnHadMutation = false;

  /**
   * 本轮失败描述（P2-2 恢复审查）：供旁路恢复监督者判断主Agent是否在正确应对失败。
   * 复用既有状态（plan_execute 预测落空 / 证据门条件），无新管道。
   */
  private describeTurnFailure(): string | undefined {
    if (this.planHandoff.pending) {
      return `plan_execute 预测落空：${this.planHandoff.pending}`;
    }
    if (this.turnHadMutation && this.turnEvidenceCount === 0) {
      return '本轮修改了文件但没有产生任何验证证据（测试/编译/lint），不能直接结束';
    }
    return undefined;
  }

  private abortController: AbortController | null = null;
  private interrupted = false;
  /** 串行化锁：确保 run() 不会并发执行 */
  private _runMutex: Promise<void> = Promise.resolve();

  /**
   * 是否处于「回合执行中」。
   *
   * 用途：`say` 的落盘 + 屏显 + 播报原本只在**回合结束**时由 takeSayStatus() 统一消费
   * （延后是为了避免历史尾部停在 user(tool_result)，见该方法注释）。
   *
   * 但**后台事件**（watch 命中 / automation 链路）调用 say 时并没有回合在跑 ——
   * 入队后永远没人消费：既没有声音、对话里也看不到那句话，
   * 而工具还返回 ok。这正是 2026-10-30 真机反复"听不到"的根因。
   *
   * 所以 submitSay 检查它：false ⇒ 当场消费（直通播报）；true ⇒ 照旧入队。
   */
  private turnActive = false;
  private recentToolNames: string[] = [];
  private currentSummary: string | undefined;
  private orchestrator: LLMOrchestrator;
  private activePlan: Plan | undefined;
  private agentRegistry?: AgentRegistry;
  private outputHandler: OutputHandler | null;
  /** ask_user 工具的交互 handler（按 loop 实例注入：构造时取 outputHandler.onAskUser，
   *  多路 UI 并发时各 loop 各自应答，不再覆盖进程内唯一全局 handler） */
  private askUserHandler: ((questions: AskUserQuestion[]) => Promise<string>) | null = null;
  /** deliver 工具：本回合交付状态（'submitted' 已交付 → finalize 判停 /
   *  'aborted' 连续失败超限 → 强制结束）。say 说话**不再**置此状态。 */
  private sayStatus: 'submitted' | 'aborted' | null = null;

  /**
   * suspend 状态（2026-11-02 · 自主模式 P2）。
   *
   * 'suspended' = 本轮以「挂起」结束，而不是「收工」。两者都会让回合停下，
   * 但 finalize 判停后写出的 stopReason 必须不同（'suspended' vs 'end_turn'）——
   * 上层要靠它区分"该去 arm 唤醒条件"和"该等人来"。
   * 混成一个 ⇒ 自主模式直接失效（没人知道该 arm 什么）。
   */
  private suspendStatus: 'suspended' | null = null;

  /** 挂起时登记的条件（null = 本轮没挂起）。由 submitSuspend 写入，takeSuspendStatus 消费并重置。 */
  private pendingSuspend: import('../tools/suspend.js').SuspendPayload | null = null;

  /**
   * 自主唤醒的预算闸门（P4 引入；2026-11-04 全局化）。
   *
   * 现在是**进程级单例** —— 各会话共享一本账。
   * 理由：每个 loop 各记一本，"6 次/小时"实际等于"6 次 × 会话数"，闸门形同虚设。
   */
  private get autoBudget(): AutoBudgetCounter {
    return getGlobalAutoBudget();
  }

  /**
   * 挂起后的定时唤醒器。
   *
   * 为什么在 loop 而不是 HeartbeatScheduler：scheduler 拿不到"枚举所有会话"的端口
   * （SchedulerSessionPort 只有 getOrCreateLoop/createEphemeralSession/destroy），
   * 而挂起是**会话内**状态。谁挂的谁负责叫醒自己，边界最干净。
   *
   * ⚠️ 这是 P4 的最小闭环：只处理 `until.afterMs`（定时兜底）。
   *    按条件触发（file/ui_region/process/port/http）已由 P5 补上 —— 见
   *    `armSuspendWatch()`，走全局 WatchService 单例（零模型采样）。
   * ✅ 进程重启后的恢复**已实现**（2026-11-04）：`restoreAutoMode()` 读 suspend.json
   *    重挂定时器 / 重 arm 监控；`afterMs` 已过期的用 setTimeout(0) 立刻醒一次，
   *    否则"每 10 分钟看看"会因重启变成"永远不看"。
   *    （旧注释曾写"未做"，已失效 —— 别据此判断功能缺失。）
   */
  /**
   * 是否已向调度器登记了定时唤醒（2026-11-04 第三步）。
   * 从 setTimeout 句柄改成 boolean：定时器现在归 `auto-supervisor` 统一持有，
   * 本实例只记"我挂没挂"（`getAutoSnapshot` 的 phase 判断要用）。
   */
  private suspendArmed = false;

  /** 本会话在调度器里的唯一 key（取消唤醒时用） */
  private readonly autoWakeKey = `auto:${Math.random().toString(36).slice(2, 10)}`;

  /**
   * P5（2026-11-04）：按条件挂起的 WatchService 监控句柄。
   * 与定时唤醒二选一 —— 定时走调度器，条件（file/ui_region/process/port/http）走这个。
   */
  private suspendWatch: { watchId: string; unsub: () => void } | null = null;

  // ── 自主模式总开关（2026-11-04）────────────────────────────────────
  // 开关**只做一件事**：写/清 `<sessionDir>/exit.json` 的出口白名单。
  // 它不主动起回合 —— 第一轮要么等用户说话，要么等 suspend 的定时唤醒。
  // 这样"开自主模式"和"开始烧钱"是两件事，用户能先开、再观察、再决定。
  private autoModeEnabled = false;
  private autoModeSince: string | null = null;

  /** 开/关自主模式。返回 exit.json 是否落盘成功（失败仍切内存态，但留痕）。 */
  setAutoMode(enabled: boolean): boolean {
    // 2026-11-04 全局化：开关写 ~/.agent/auto.json（进程级），**不再写会话级 exit.json**。
    // 理由：auto 是全局状态（未来要在 session 之上加调度），挂单会话里语义就错。
    // 会话级 exit.json 依旧优先（可作单会话例外），所以关的时候要顺手清掉它，
    // 否则"关不掉"——会话级文件会一直盖住全局的 false。
    // ⚠️ 必须带上已有的预算字段：saveGlobalAuto 是**整份覆盖**，只传 enabled 会把
    //    auto.json 里的 budgetPerHour/budgetPerDay 抹掉（等于点一下开关，预算配置回归默认）。
    const prev = loadGlobalAuto();
    const ok = saveGlobalAuto({
      enabled,
      budgetPerHour: prev.budgetPerHour,
      budgetPerDay: prev.budgetPerDay,
    });
    // 预算单例按配置构造 ⇒ 配置变过就要重建，否则沿用旧 cfg（改了预算不生效）
    resetGlobalAutoBudget();
    if (!enabled) clearExitConfig(this.sessionDir);
    this.autoModeEnabled = enabled;
    this.autoModeSince = enabled ? new Date().toISOString() : null;
    // 缓存必须失效 —— 下一次 activeExitPolicies 要读到新配置
    this.exitConfigCache = undefined;
    if (!enabled) this.clearSuspendTimer();
    if (!ok) this.logger?.warn?.('auto: 全局配置落盘失败，开关仅内存生效');
    return ok;
  }

  /**
   * 运行期改自主唤醒预算（2026-11-05 补）。
   *
   * 背景：以前协议 `auto.setBudget` 的后端是个空实现（只回快照），所以 TUI
   * `/auto budget 6 100` 会"显示成功但数字不变"。这里把写入真正接通。
   *
   * 三件事必须一起做，少一件就是假的：
   *   1. **写盘** —— `~/.agent/auto.json` 是唯一真相源，不落盘重启就回退
   *   2. **重建预算单例** —— `getGlobalAutoBudget()` 是进程级单例、按 cfg 构造，
   *      不 reset 就沿用旧上限（改了等于没改）
   *   3. **不动开关** —— 预算与开关是两个正交维度，改上限不该顺带开/关自主模式
   *
   * ⚠️ `resetGlobalAutoBudget()` 会**连同滑动窗口计数一起清零**（stamps 是内存态），
   *    也就是"调高上限"同时会清空今日已用次数。方向上是"多给机会"，与既有取向
   *    一致（重启同样归零），故接受；若要精确保留计数，需让 counter 支持换 cfg 不换 stamps。
   */
  setAutoBudget(budget: { perHour?: number; perDay?: number }): boolean {
    const prev = loadGlobalAuto();
    const ok = saveGlobalAuto({
      enabled: prev.enabled,
      // undefined = 保持原值（调用方只改其中一个维度是合法的）
      budgetPerHour: budget.perHour ?? prev.budgetPerHour,
      budgetPerDay: budget.perDay ?? prev.budgetPerDay,
    });
    resetGlobalAutoBudget();
    if (!ok) this.logger?.warn?.('auto: 预算落盘失败，仅内存生效');
    return ok;
  }

  /**
   * 启动时恢复自主模式（2026-11-04）。
   *
   * 恢复两件事：
   *   1. **开关**：`exit.json` 允许 suspend 且不允许 end_turn ⇒ 视为自主模式开着
   *   2. **挂起条件**：`suspend.json` 存在 ⇒ 重新 arm（定时 / 按事件）
   *
   * ⚠️ 过期处理：`afterMs` 已经过去的要**立即唤醒一次**而不是丢弃 ——
   *    否则进程每重启一次，"每 10 分钟看看"就变成"永远不看了"。
   *    用 `setTimeout(0)` 而非在 constructor 里同步起回合：后者会在装配中途递归进 run()。
   */
  private restoreAutoMode(): void {
    // 2026-11-04 全局化：会话级 exit.json 优先（单会话例外），否则看全局开关。
    const sessionCfg = loadExitConfig(this.sessionDir);
    this.autoModeEnabled = sessionCfg
      ? isExitAllowed(sessionCfg, 'suspend') && !isExitAllowed(sessionCfg, 'end_turn')
      : loadGlobalAuto().enabled;
    if (this.autoModeEnabled) this.autoModeSince = new Date().toISOString();

    const pending = loadSuspendState(this.sessionDir);
    if (!pending) return;
    if (!this.autoModeEnabled) {
      // 条件还在但自主模式已关：清掉残留，免得下次开启时冒出「幽灵唤醒」
      clearSuspendState(this.sessionDir);
      return;
    }

    const ms = pending.until.afterMs;
    if (typeof ms === 'number' && ms > 0) {
      const armedAt = Date.parse(pending.armedAt ?? '');
      const remain = (Number.isFinite(armedAt) ? armedAt : Date.now()) + ms - Date.now();
      this.logger?.info?.('auto: 恢复挂起条件（定时）', { remainMs: remain });
      if (remain <= 0) {
        // 已经过期 ⇒ 下一拍立刻唤醒，别丢掉
        this.suspendArmed = true;
        scheduleWake(this.autoWakeKey, 0, () => {
          this.suspendArmed = false;
          this.onSuspendTimerFire(pending);
        });
        return;
      }
      this.armSuspendTimer({ ...pending, until: { ...pending.until, afterMs: remain } });
      return;
    }

    this.logger?.info?.('auto: 恢复挂起条件（按事件）', { kind: pending.until.kind });
    this.armSuspendWatch(pending);
  }

  isAutoModeEnabled(): boolean {
    return this.autoModeEnabled;
  }

  /** 自主模式快照（返回普通对象，不引 ui-protocol 类型，避免反向依赖） */
  getAutoSnapshot(): {
    phase: 'off' | 'running' | 'suspended' | 'silent';
    since: string;
    budget: { usedThisHour: number; limitThisHour: number; usedToday: number; limitToday: number };
    armed: Array<{ id: string; kind: string; note?: string }>;
  } {
    const usage = this.autoBudget.usage();
    // 上限读**生效配置**（autoBudget.config），不是 DEFAULT_AUTO_BUDGET ——
    // 否则 auto.json 把每日额改成 100，UI 仍显示 30（配置回声式欺骗）。
    const budgetCfg = this.autoBudget.config;
    const phase: 'off' | 'running' | 'suspended' | 'silent' = !this.autoModeEnabled
      ? 'off'
      : this.suspendArmed || this.suspendWatch || this.pendingSuspend
        ? 'suspended'
        : 'silent';
    return {
      phase,
      since: this.autoModeSince ?? new Date(0).toISOString(),
      budget: {
        usedThisHour: usage.usedThisHour,
        limitThisHour: budgetCfg.perHour,
        usedToday: usage.usedToday,
        limitToday: budgetCfg.perDay,
      },
      armed: [],
    };
  }
  /** 连续校验失败次数（deliver 失败时 toolCalled 仍为 true，会重置
   *  idleTurnCount 使空转兜底失效，故需独立上限，防空转到 maxTurns） */
  private sayFailureCount = 0;
  /** 本回合待落盘的输出队列（say「说话」与 deliver「交付」共用一条通道）——
   *  延后到 tool_result 之后落盘，见 takeSayStatus 注释。
   *  为什么是队列而不是单槽（2026-10-25）：say 不再结束回合后，一次回合内可以
   *  说多句，单槽会被后一句覆盖 ⇒ 前面说的话凭空消失。 */
  private pendingOutputs: Array<{
    kind: 'say' | 'deliver';
    content: string;
    title?: string;
    voice?: import('../tools/say.js').SayVoiceOptions;
  }> = [];
  // ── goal 模式（2026-10-10：只改出口 —— 不达成目标不退出 LOOP）────────────
  /** goal 状态（session 级，落 <sessionDir>/goal.json，跨 restart 存活） */
  private goalState: GoalState | null = null;
  /** finish_goal 通过审查的回合标志（预填进 TurnState，finalize 消费即重置） */
  private goalStatus: 'achieved' | null = null;
  /** 审查官实现（装配方经 setGoalReviewer 注入；未注入 → 视为审查不可用） */
  private goalReviewer: ((req: GoalReviewRequest) => Promise<GoalReviewResult>) | null = null;
  private compressCount = 0;
  private needsAggressiveCompress = false;
  private cacheHitTokens = 0;
  private cacheMissTokens = 0;
  /** 会话累计输入 token 总量（llm 阶段逐轮累加，TUI 显示用） */
  private totalInputTokens = 0;
  /** 会话累计输出 token 总量（llm 阶段逐轮累加，TUI 显示用） */
  private totalOutputTokens = 0;
  private cacheTurns: CacheTurnRecord[] = [];
  /** 本回合（一次 run）的缓存记录起点索引 —— 用于在回合结束时算"本回合均值" */
  private turnCacheFrom = 0;
  private logCacheHits: boolean;
  private currentTurn = 0;
  /** 公开只读访问器 — 供 TurnRecorder / RollbackTool 等查询当前回合号 */
  get turnNumber(): number { return this.currentTurn; }

  /**
   * 公开只读访问器 — **当前会话目录**（活取值：`switch_session` 应用后随即更新）。
   *
   * 为什么需要：装配期 `registerContextSources` 捕获的 `sessionDir` 在会话切换后会**陈旧**
   * —— loop 实例跨会话存活（`applyPendingSessionSwitch()` 直接改写私有 `sessionDir`）。
   * 因此凡「需要当前会话」的 ContextSource.getContent() 必须经此**每轮现取**，
   * 不得捕获装配期的值；否则读/写目录不对称（写入端用实时目录、读取端用旧目录）。
   */
  get currentSessionDir(): string { return this.sessionDir; }

  /**
   * 公开只读访问器 — **目标会话目录**（已切但还没到轮次边界时指向新目录）。
   *
   * 与 currentSessionDir 的区别是"用户现在看着哪个会话" vs "本轮正在往哪写"：
   * switchSession 只登记 pendingSessionDir（真正生效要等轮次边界，否则本轮
   * tool_result 会落进新目录）。于是空闲状态下切会话后，currentSessionDir 仍是旧的，
   * 而**用户界面上显示的已经是新会话**。
   *
   * 谁要用它：判断"用户要删的这个会话是不是他正在看的那个"（session.delete 自愈）。
   * 写入路径**不要**用它 —— 写入必须跟着 currentSessionDir。
   */
  get targetSessionDir(): string { return this.pendingSessionDir ?? this.sessionDir; }
  private lastSavedSummary: string | undefined;
  private pendingImpactInfo: string | null = null;
  private requestId: string;
  private logger: ReturnType<typeof createLogger>;
  private flowRegistry: MachineRegistry;
  /** 旁路Agent 管理器（factory 注入） */
  bypassManager?: import('../bypass/manager.js').BypassManager;
  /** 本轮用户消息的旁路注入缓存（preTurn 首轮产出，后续迭代复用） */
  private _bypassInjections?: import('../bypass/types.js').Injection[];
  /**
   * 模式语音钩子（ModeVoiceHook；factory 在 TTS 能力启用时装配，当前由陪伴模式消费）。
   * postTurn 后台调用，实现方自行排队与降级，绝不阻塞回合。
   */
  modeVoice?: {
    onTurnEnd(
      text: string,
      character: string,
      notify: (type: string, payload?: unknown) => void,
      overrides?: { voice?: string; voiceId?: string; tone?: string; sayId?: string },
    ): void;
  };
  /**
   * say 语音播报钩子（say-voice 插件装配；与 modeVoice 同语义的第二个语音面）。
   * takeSayStatus 屏显后调用：实现方自行排队（忙时留最新）与降级，绝不阻塞回合。
   * 未装配（插件停用）= 无语音能力，say 照常交付文字，语音参数安全忽略。
   */
  sayVoice?: {
    onSayDelivered(
      text: string,
      opts: import('../tools/say.js').SayVoiceOptions,
      notify: (type: string, payload?: unknown) => void,
    ): void;
  };

  /** companion_say 等协议工具执行时捕获表达（转交当前 Router 的输出协议） */
  recordCompanionExpression(e: { text: string; as: 'speak' | 'think'; tone?: string }): void {
    this.activeRouter.outputProtocol?.recordExpression(e);
  }

  /** 工具层向 UI 推送协议事件（companion.say / companion.voice 等） */
  emitUiEvent(type: string, payload?: unknown): void {
    this.outputHandler?.onEvent?.(type, payload);
  }

  /** 当前轮识别出的意图（orchestrator preTurn 产出，供 compose 和 postTurn 消费） */
  private _currentIntent: string | null = null;
  private activeProvider?: Provider;
  private scheduler: HeartbeatScheduler | null = null;
  private schedulerInitialized = false;
  /** 定时任务触发后待注入对话的通知 */
  pendingTaskNotifications: Array<{ name: string; firedAt: string }> = [];
  /** 异步子Agent 完成后的结果队列（delegate-tool 写入，主循环消费） */
  pendingAsyncResults: Array<{ handle: string; agentName: string; status: 'completed' | 'failed'; result?: string; error?: string }> = [];
  /** 当前正在执行的定时任务名（供 TUI 显示上下文），run 前设置，run 后清除 */
  pendingTaskName: string | null = null;
  /** 知识库状态引用（factory 注入） */
  kbState: { lastQuery: string } | null = null;
  /** 图片索引存储（会话级） */
  readonly imageStore = new ImageStore();
  /** 待注入图片队列（view_image 工具填充，下次 compose 前消费） */
  readonly pendingImageInjections: Array<{ imgId: string; data: string; media_type: string; origin?: string; fromChannel?: boolean }> = [];
  /** 原生视频/音频待注入（view_media 产出；context 阶段按 inputTypes 门控注入） */
  readonly pendingMediaInjections: Array<{ type: 'video' | 'audio'; media_type: string; data: string; origin?: string }> = [];
  /** 渠道预取图片（渠道层在 run() 前写入，_runInternal 一次性消费） */
  channelImages: Array<{ data: string; media_type: string }> | null = null;
  /** Fallback 通知（onFallback 回调写入，runTurn 一次性消费后清空） */
  pendingFallbackInfo: string | null = null;
  /** 降级链恢复主 Provider 通知（onRecover 回调写入，runTurn 一次性消费后清空） */
  pendingRecoverInfo: string | null = null;
  /** 当前激活的上下文路由器，初始化为 NormalRouter，首次 syncRouter() 时按 session type 同步 */
  activeRouter: IContextRouter = new NormalRouter();
  /**
   * 当前会话类型 = 模式真源（boot 从 meta.json type 读入；切 Router 后跟随 Router 名）。
   * syncRouter() 按它解析 Router；未知类型（无对应 Router 注册）保持当前 Router 不动。
   */
  private _sessionType: SessionType = 'normal';
  get sessionType(): SessionType {
    return this._sessionType;
  }
  /** 装配侧注入启动模式（boot 的 sessionType：恢复自 meta.json，新建为 startup.defaultMode） */
  setSessionType(type: SessionType): void {
    this._sessionType = type;
  }
  /** Whether any tools were executed inline during the current stream */
  private inlineToolExecuted = false;
  /** Stores results from inline tool execution, keyed by tool_use_id */
  private inlineToolResults: Map<string, { content: string; isError: boolean }> = new Map();
  /**
   * 待应用的会话切换目标（switch_session 登记，**轮次边界**才真正生效）。
   * 见 switchSession() 的说明：切换若在工具执行中途生效，本轮 tool_result 会落进
   * 目标会话，原会话留下孤儿 tool_use（严格厂商 400 → 切换"做一半" → agent 反复补做）。
   */
  private pendingSessionDir: string | null = null;
  /** Tools that require user confirmation before execution */
  private dangerousTools: Set<string>;
  /** Tools whitelisted by user (skip confirmation — session-level, from 'always' response) */
  private allowlistTools: Set<string>;
  /**
   * 经用户确认放行的「可写根」（会话级）——与工作区围栏（path-sandbox）**共享同一引用**：
   * 权限层（loop-tools）在确认通过后写入，围栏在 execute 前读取。
   * 语义：越界写入不是"不可能"，而是"需要点头"（2026-10-13 权限统一）。
   */
  private approvedWriteRoots: Set<string>;
  /**
   * 工作区围栏参数（与装配层传给 applyWorkspaceFence 的完全同源）：
   * 权限层据此**提前**判定「越界写入」，从而在工具级白名单之外仍要求确认。
   * 缺省 undefined ⇒ 权限层不做越界预判，退回纯工具级判定（旧行为）。
   */
  private workspaceFenceRoot?: string;
  private workspaceFenceExtraRoots: readonly string[] = [];
  /**
   * 会话级执行档位（plan / confirm / auto / full）—— 权限的唯一真源。
   * 见 orchestrator/permission-profile.ts；持久化在 `<sessionDir>/allowlist.json`。
   * 「是否全放行」不再单独存字段（2026-10-24 收尾审计删掉 unrestrictedTools：
   * 它是 `=== 'full'` 的派生值，只写不读，正是"两份状态漂移"的现成隐患）；
   * 需要时直接判 `this.permissionProfile === 'full'`。
   */
  private permissionProfile: PermissionProfile = DEFAULT_PERMISSION_PROFILE;
  /**
   * 「AOR 由会话持久化恢复」的提示只发一次。
   * 重启后权限条不会再弹，不主动说一句用户就会忘掉自己仍处于全放行（2026-10-13）。
   */
  private aorRestoreNotified = false;
  /** Allowed bash commands (glob pattern matched, from config) */
  private allowedCommands: Set<string> = new Set();
  private configCenter?: RuntimeConfigCenter;
  private contextDirty = false;
  private loopGuard: LoopGuard;
  private resultBuffer: ToolResultBuffer;
  private bundleRegistry?: ToolBundleRegistry;
  private gitManager: GitManager;
  private switchingProvider = false;
  private lastContextTokens = 0;
  /** 公开只读访问器 — 供 UI 契约层（state.get）读取当前上下文 token 占用 */
  get contextTokensUsed(): number { return this.lastContextTokens; }
  private pendingCompression: Promise<CompressionResult | null> | null = null;

  // ── 内核服务（闭包触手正规化：旧 5 个裸闭包收敛为两个具名服务） ──
  private readonly toolService: ToolService;
  private readonly clusterService: ClusterService;

  private lifecycleSupervisor: LifecycleSupervisor | null = null;
  private previousProviderWasLocal = false;
  /** 当前 AgentLoop 的 thinking 状态（per-session 隔离） */
  private thinkingEnabled: boolean = false;
  private thinkingEffort: string | number | undefined = undefined;

  /**
   * 主循环钩子总线（P1 M2）—— 10 个钩子点在 runTurn/_runInternal 上挂载，
   * 插件经 PluginHost 的 ctx.onHook/aroundHook 接入（可短路/包裹）。
   * 无订阅者时 emit 走快路径，零开销。
   */
  readonly loopHooks: LoopHookBus;

  /**
   * 插件宿主（P1 M7）—— 挂载面即主循环钩子总线（loopHooks）。
   * 插件经 ctx.onHook/aroundHook 观察/拦截 10 个主循环钩子点（如 beforeToolExecute 权限链）。
   * 与旧 PluginManager（plugins/index.js）并存：前者是内核原语只管生命周期与回滚，
   * 后者保留发现与装载职责（P2 改造为构建于 PluginHost 之上）。
   * 空宿主零开销：不挂插件不影响任何逻辑。
   */
  readonly pluginHost: PluginHost<Record<string, unknown>, LoopHooks>;

  /**
   * P1 M3 内核管道 —— 配置驱动、模块可替换的执行链。
   * 当前仅 input/finalize 槽位启用（真实执行），其余槽位 M4-M6 逐步点亮。
   * 槽位本身是接缝：插件可经 PluginHost 的 aroundHook 拦截/短路单个槽位。
   */
  private readonly pipeline: Pipeline<TurnState, Record<string, unknown>, StageServiceMap>;


  /** 阶段模块的内核服务表（conversationStore / turnRecorder / sessionDir …） */
  private readonly stageServices = new Map<StageServiceKey, unknown>();

  constructor(services: AgentLoopServices, opts: AgentLoopConfigOptions) {
    // 服务表（AgentLoopServices）：业务对象
    const {
      provider, contextComposer, compressor, orchestrator, toolExecutor, toolRegistry,
      conversationStore, eventStore, statsManager, summaryStore,
      outputHandler, skillRegistry, mcpBridge,
      dependencyAnalyzer, agentRegistry, flowRegistry, providerRouter,
      configCenter, modelRouter, turnRecorder,
    } = services;
    // 配置层（AgentLoopConfigOptions）：字面量/策略集合
    const { sessionDir, maxTurns, maxContextTokens, personaDir, dangerousTools, allowlistTools, approvedWriteRoots, workspaceFenceRoot, workspaceFenceExtraRoots, loopHooks, pluginHost, planHandoff } = opts;
    // ── 依赖注入（显式赋值，替代旧位置参数属性） ──
    this.provider = provider;
    this.contextComposer = contextComposer;
    this.compressor = compressor;
    this.toolExecutor = toolExecutor;
    this.toolRegistry = toolRegistry;
    this.conversationStore = conversationStore;
    this.eventStore = eventStore;
    this.statsManager = statsManager;
    this.sessionDir = sessionDir;
    this.summaryStore = summaryStore;
    this.maxTurns = maxTurns ?? getDefaultConfig().session.maxTurns;
    this.skillRegistry = skillRegistry;
    this.mcpBridge = mcpBridge;
    this.dependencyAnalyzer = dependencyAnalyzer;
    this.personaDir = personaDir;
    this.providerRouter = providerRouter;
    this.modelRouter = modelRouter;
    this.turnRecorder = turnRecorder;
    this.planHandoff = planHandoff ?? { pending: null };

    this.loopHooks = loopHooks ?? createLoopHookBus();
    // ── P1 M7：插件宿主 + P1 收官：createKernel() 统一装配 ──
    const kernel: KernelComponents = createKernel({
      configCenter,
      loopHooks: this.loopHooks,
      pluginHost,
    });
    this.pluginHost = kernel.pluginHost;
    // ── 阶段服务表（供 makeStageCtx 注入到管道上下文） ──
    this.stageServices.set('conversationStore', conversationStore);
    this.stageServices.set('configCenter', configCenter);
    this.stageServices.set('compressor', compressor);
    this.stageServices.set('turnRecorder', turnRecorder);
    this.stageServices.set('sessionDir', sessionDir);
    this.pipeline = kernel.pipeline;
    this.orchestrator = orchestrator;
    this.outputHandler = outputHandler ?? null;
    // 回调所有权转移：显式 bind —— 摘取方法后工具侧是裸调用（handler(questions)），
    // 若实现类是普通方法且依赖 this（如 ProtocolOutputHandler.pending），this 会丢。
    this.askUserHandler = outputHandler?.onAskUser
      ? (outputHandler.onAskUser.bind(outputHandler) as (questions: AskUserQuestion[]) => Promise<string>)
      : null;
    this.agentRegistry = agentRegistry;
    // MachineRegistry 由 factory.ts 注入，不创建默认实例（空注册表无实际作用）
    this.flowRegistry = flowRegistry!;
    this.dangerousTools = dangerousTools ?? new Set(deriveDangerousTools(() => this.toolRegistry.getAll()));
    this.allowlistTools = allowlistTools ?? new Set();
    this.approvedWriteRoots = approvedWriteRoots ?? new Set();
    // 围栏参数（与装配层 applyWorkspaceFence **同源**）——权限层据此判定「越界写入」。
    // ⚠️ 漏赋值 ⇒ 越界预判永久失效且**不报错**（静默）⇒ 改这里时三处（opts/字段/此处）同查。
    this.workspaceFenceRoot = workspaceFenceRoot;
    this.workspaceFenceExtraRoots = workspaceFenceExtraRoots ?? [];
    // ── AOR 会话级持久化恢复（2026-10-13）──
    // 用**同步**读：构造函数本身是同步的，异步回填会与首轮工具调用竞态
    //（明明持久化了却仍弹一次权限条 —— 偶发不确定性比慢几十微秒坏得多）。
    // ⚠️ 只认本 sessionDir ⇒ **不跨会话**（防越权的第一道闸；换会话即恢复默认）。
    // ⚠️ 不动围栏：`.git` 仍恒拒，越界写入仍走围栏判定（AOR 只免掉"弹条"这一步）。
    // 2026-10-24：真源是 profile（isUnrestrictedSync 已随僵尸字段一并删除）。
    this.permissionProfile = sessionAllowlist.getProfileSync(sessionDir);
    // 会话重启后回填（allowlist.json 的 allowedWriteRoots）—— 让"总是允许"跨 restart 存活。
    // 与 allowedTools 同属会话级白名单，故在同处恢复。
    void sessionAllowlist.getWriteRoots(sessionDir).then((roots) => {
      for (const r of roots) this.approvedWriteRoots.add(r);
    }).catch(() => {});
    this.configCenter = configCenter;
    // 优先级：configCenter（配置为权威）→ opts.maxContextTokens（调用方显式传入）
    // → DEFAULT。修复：原实现忽略 opts.maxContextTokens 且 configCenter 未配时
    // 返回 undefined（无兜底）→ context 阶段阈值 NaN 永不触发压缩。
    this.maxContextTokens = configCenter
      ? (configCenter.get<number>('session.maxContext') ?? maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS)
      : (maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS);
    this.requestId = crypto.randomUUID();
    this.logger = createLogger('AgentLoop').child('request', { requestId: this.requestId });
    this.gitManager = new GitManager(process.cwd());

    const stormWindowSize = this.configCenter ? (this.configCenter.get('repair.storm.windowSize') as number) : undefined;
    const stormThreshold = this.configCenter ? (this.configCenter.get('repair.storm.threshold') as number) : undefined;
    const stormExempt = this.configCenter ? (this.configCenter.get('repair.storm.stormExemptTools') as string[]) : undefined;
    const textLoopEnabled = this.configCenter ? (this.configCenter.get('repair.textLoop.enabled') as boolean) : undefined;
    const textLoopSim = this.configCenter ? (this.configCenter.get('repair.textLoop.similarity') as number) : undefined;
    const textLoopThresh = this.configCenter ? (this.configCenter.get('repair.textLoop.threshold') as number) : undefined;

    this.loopGuard = new LoopGuard({
      tool: {
        enabled: true,
        windowSize: typeof stormWindowSize === 'number' && stormWindowSize > 0 ? stormWindowSize : 6,
        threshold: typeof stormThreshold === 'number' && stormThreshold > 0 ? stormThreshold : 3,
        exemptTools: Array.isArray(stormExempt) ? stormExempt : [],
      },
      text: {
        enabled: textLoopEnabled !== false,
        windowSize: 6,
        threshold: typeof textLoopThresh === 'number' && textLoopThresh > 0 ? textLoopThresh : 3,
        minLength: 30,
        similarity: typeof textLoopSim === 'number' && textLoopSim > 0 ? textLoopSim : 0.75,
      },
    });

    const bufferEnabled = this.configCenter ? (this.configCenter.get('tools.resultBuffer.enabled') as boolean) : undefined;
    const bufferThreshold = this.configCenter ? (this.configCenter.get('tools.resultBuffer.threshold') as number) : undefined;
    const bufferIncludePreview = this.configCenter ? (this.configCenter.get('tools.resultBuffer.includePreview') as boolean) : undefined;
    const bufferPreviewChars = this.configCenter ? (this.configCenter.get('tools.resultBuffer.previewChars') as number) : undefined;

    this.resultBuffer = new ToolResultBuffer({
      sessionDir: this.sessionDir,
      enabled: typeof bufferEnabled === 'boolean' ? bufferEnabled : true,
      threshold: typeof bufferThreshold === 'number' && bufferThreshold > 0 ? bufferThreshold : 16384,
      includePreview: typeof bufferIncludePreview === 'boolean' ? bufferIncludePreview : true,
      previewChars: typeof bufferPreviewChars === 'number' && bufferPreviewChars > 0 ? bufferPreviewChars : 500,
    });

    this.logCacheHits = this.configCenter
      ? (this.configCenter.get('logging.logCacheHits') as boolean) === true
      : false;

    // ── Restore persisted values from configCenter ──
    if (this.configCenter) {
      // Restore allowedTools (session-level allowlist)
      const persistedAllowedTools = this.configCenter.get('safety.allowedTools') as unknown as string[] | undefined;
      if (Array.isArray(persistedAllowedTools) && persistedAllowedTools.length > 0) {
        this.allowlistTools = new Set(persistedAllowedTools);
      }

      // Restore allowedCommands (bash glob patterns)
      const persistedAllowedCommands = this.configCenter.get('safety.allowedCommands') as unknown as string[] | undefined;
      if (Array.isArray(persistedAllowedCommands) && persistedAllowedCommands.length > 0) {
        this.allowedCommands = new Set(persistedAllowedCommands);
      }

      // Restore dangerousTools：配置显式名单为加性覆盖（在 sideEffect 推导集之上追加）
      const persistedDangerousTools = this.configCenter.get('safety.dangerousTools') as unknown as string[] | undefined;
      this.dangerousTools = new Set([
        ...deriveDangerousTools(() => this.toolRegistry.getAll()),
        ...(Array.isArray(persistedDangerousTools) ? persistedDangerousTools : []),
      ]);

      // 思考开关（2026-10-03 起）：唯一真源 = 通道级 `thinking`（model-channels.json），
      // 已在通道创建时经 applyChannelThinking → provider.setThinking 生效。
      // 全局 `provider.enableThinking` 已删除，此处不再重复设置（原先它会压过通道配置）。
      // 保留 thinkingEnabled 状态供 getTurnInfo/UI 只读展示。
      // L1 优先：通道 modelMeta（discover 拿到的 reasoning）覆盖目录判断。
      const modelMeta = this.provider.getModelMeta?.();
      const meta = getModelInfo(this.provider.getProviderType(), this.provider.getModel());
      this.thinkingEnabled = modelMeta?.reasoning ?? (meta?.reasoningEffort !== undefined);
    }

    // ── Load persisted allowlist from session directory ──
    sessionAllowlist.load(this.sessionDir).then(data => {
      for (const tool of data.allowedTools) {
        this.allowlistTools.add(tool);
      }
      for (const cmd of data.allowedCommands) {
        this.allowedCommands.add(cmd);
      }
    }).catch(() => {});

    // ── RuntimeConfigCenter watch subscriptions ──
    if (this.configCenter) {
      // Subscribe to dangerous tools changes
      this.configCenter.watch('safety.dangerousTools', (event) => {
        const list = Array.isArray(event.newValue) ? (event.newValue as string[]) : [];
        this.dangerousTools = new Set([...deriveDangerousTools(() => this.toolRegistry.getAll()), ...list]);
      });

      // Subscribe to allowed commands (bash glob patterns)
      this.configCenter.watch('safety.allowedCommands', (event) => {
        this.allowedCommands = new Set(event.newValue as string[]);
      });

      // Subscribe to context changes (mark dirty for next compose)
      this.configCenter.watch('context.*', (_event) => {
        this.contextDirty = true;
      });

      // 思考模式由 providers.json 中模型的 reasoningEffort 控制，启动时自动应用
      // 运行时通过 /model thinking <on|off|high|max> 临时覆盖
    }

    // ── 注册 view_image / view_media 工具（依赖 ImageStore + 注入队列） ──
    // 2026-11-21：加视觉能力闸门。当前模型 vision=false 时（如 deepseek-v4-flash），
    // context 阶段根本不会把图放进请求 ⇒ 旧行为下工具仍回「will be visible next response」，
    // 我于是以为看到了、其实没看到。闸门必须在工具层，让回执如实说「没送达」。
    // 用 getActiveProvider 近似「本轮实际发送模型」：工具执行发生在同一 turn 内，
    // 而 provider 是每轮开头一次性确定的，二者在此期间一致。
    this.toolRegistry.register(
      createViewImageTool(this.imageStore, this.pendingImageInjections, {
        getVisionSupport: () => this.getActiveProvider().getCapabilities?.()?.vision ?? false,
        getModelLabel: () => this.getActiveProvider().getModel?.(),
      }),
    );
    this.toolRegistry.register(
      createViewMediaTool(this.imageStore, this.pendingImageInjections, this.pendingMediaInjections, {
        getInputTypes: () => this.getActiveProvider().getCapabilities?.()?.inputTypes,
        getVisionSupport: () => this.getActiveProvider().getCapabilities?.()?.vision ?? false,
        getModelLabel: () => this.getActiveProvider().getModel?.(),
        getVideoInlineMaxBytes: () => this.configCenter?.get('multimodal.videoInlineMaxBytes') as number | undefined,
        getVideoMaxFrames: () => this.configCenter?.get('multimodal.videoMaxFrames') as number | undefined,
        getAudioInlineMaxBytes: () => this.configCenter?.get('multimodal.audioInlineMaxBytes') as number | undefined,
      }),
    );

    // ── P1 M4：context 阶段服务注册（值型服务放构造末尾，确保字段赋值完成） ──
    this.stageServices.set('toolRegistry', this.toolRegistry);
    this.stageServices.set('contextComposer', this.contextComposer);
    this.stageServices.set('summaryStore', this.summaryStore);
    this.stageServices.set('statsManager', this.statsManager);
    this.stageServices.set('gitManager', this.gitManager);
    this.stageServices.set('outputHandler', this.outputHandler);
    this.stageServices.set('maxContextTokens', this.maxContextTokens);
    this.stageServices.set('personaDir', this.personaDir);
    this.stageServices.set('bundleRegistry', this.bundleRegistry);
    this.stageServices.set('kbState', this.kbState);
    this.stageServices.set('loopHooks', this.loopHooks);
    // 惰性闭包：activeRouter 是 getter（随 companion 模式切换）
    this.stageServices.set('getRouter', () => this.activeRouter);
    // ── goal 模式（2026-10-10）──
    // ① 从盘上恢复 goal 状态（跨 restart 存活 —— 用户要的「自我递归改进」场景）；
    // ② 给 context 阶段注入工具过滤器，与执行侧 makeToolExecContext **同源**（避免两处不同序）。
    this.goalState = loadGoalState(sessionDir);
    // 自主模式恢复（2026-11-04）：读 exit.json 定开关，读 suspend.json 重新 arm。
    // ⚠️ 必须放在 goalState 之后；且内部用 setTimeout(0) 延迟起回合 ——
    //    构造期间同步 run() 会递归进还没装配完的 pipeline。
    this.restoreAutoMode();
    this.stageServices.set('getGoalState', () => this.getGoalState());
    this.stageServices.set('filterToolsForGoal', (defs: ToolDefinition[]) => this.filterToolsForGoal(defs));
    // ── P1 M5：llm/tools 阶段服务注册 ──
    this.stageServices.set('eventStore', this.eventStore);
    this.stageServices.set('orchestrator', orchestrator);
    // ── 闭包触手正规化：旧 5 个裸闭包（clusterTransform/deepCompressRestore/
    //    executeSingleInline/flushInline/executeTools）收敛为两个具名服务 ──
    this.toolService = createToolService(() => this.makeToolExecContext());
    this.clusterService = createClusterService(() => this.makeClusterDeps());
    this.stageServices.set('toolService', this.toolService);
    this.stageServices.set('clusterService', this.clusterService);
    // ── P1 M6：bypass 阶段服务注册（bypassManager 由 factory 构造后注入 → 惰性闭包） ──
    this.stageServices.set('bypassManager', () => this.bypassManager);
  }

  /**
   * 中断当前运行：设置 interrupted 标志，中止 Provider 请求，
   * 并通过 OutputHandler 通知上层
   */
  interrupt(): void {
    this.interrupted = true;
    this.abortController?.abort();
    this.outputHandler?.onInterrupt?.();
    this.outputHandler?.onStatus?.('Operation interrupted.', 'warn');
  }

  /** Get current turn/mode info for status display */
  getTurnInfo(turnCount: number, tokensUsed: number): TurnInfo {
    let planStepsTotal: number | undefined;
    let planStepsDone: number | undefined;
    if (this.activePlan) {
      planStepsTotal = this.activePlan.steps.length;
      planStepsDone = this.activePlan.steps.filter(
        s => s.status as string === 'completed',
      ).length;
    }
    const hasCache = this.cacheHitTokens > 0 || this.cacheMissTokens > 0;
    // 命中率两个口径并存：
    //   cacheHitRate    —— 最近一轮（噪声大，用于诊断"刚发生了什么"）
    //   cacheHitRateAvg —— 会话级 token 加权平均（UI 主显示，回答"缓存到底省了多少"）
    const latestTurn = this.cacheTurns.at(-1);
    return {
      turnCount,
      maxTurns: this.maxTurns,
      tokensUsed,
      maxContextTokens: this.maxContextTokens,
      planStepsTotal,
      planStepsDone,
      sessionId: path.basename(this.sessionDir),
      compressCount: this.compressCount,
      cacheHitTokens: hasCache ? this.cacheHitTokens : undefined,
      cacheMissTokens: hasCache ? this.cacheMissTokens : undefined,
      cacheHitRate: latestTurn ? Math.round(latestTurn.hitRate * 10) / 10 : undefined,
      cacheHitRateAvg: averageHitRate(this.cacheTurns),
      // 本回合（一次 run）加权均值 + 轮次数（轻量计数，供逐轮事件复用）
      cacheHitRateTurnAvg: averageHitRate(this.cacheTurns.slice(this.turnCacheFrom)),
      cacheTurnsCount: this.cacheTurns.length,
      // 显示片段：口径选择 + 格式化都在后端完成，UI 只插值（回合结束优先"本回合均值"）
      cacheDisplay: formatCacheDisplay({
        turnAvg: averageHitRate(this.cacheTurns.slice(this.turnCacheFrom)),
        last: latestTurn ? Math.round(latestTurn.hitRate * 10) / 10 : undefined,
        avg: averageHitRate(this.cacheTurns),
      }),
      cacheHistory: this.cacheTurns.length > 0 ? [...this.cacheTurns] : undefined,
      totalInputTokens: this.totalInputTokens,
      totalOutputTokens: this.totalOutputTokens,
    };
  }

  private getRecentToolCallNames(): string[] {
    return this.recentToolNames;
  }

  /**
   * 就地切换到指定 session（**延迟生效**）。
   *
   * 只登记目标，真正切换发生在本轮所有落盘完毕后的轮次边界
   * （主循环 → applyPendingSessionSwitch）。
   *
   * 为什么不能立即切：本轮 tool_result 必须落在**发起调用的会话**里。若当场改
   * this.sessionDir，工具结果 flush 时用的是下一轮 ctx 的新目录 → 结果写进目标
   * 会话、原会话留下孤儿 tool_use → 严格厂商（DeepSeek/OpenAI）整请求 400 →
   * 该会话不可用，且 agent 会认为切换"没做成"而在后续轮次反复补做（2026-09-17
   * 实测：微信渠道因此被反复切走、与 TUI 串台）。
   */
  async switchSession(newSessionDir: string): Promise<void> {
    // ── 跨模式切换守卫（2026-09-30）────────────────────────────────
    // 会话与模式一一归属（分桶即约束）⇒ **只能切到本模式的会话**。
    // 判定不了（说不清）就放行 —— 拦错比放行错更糟：把一次正当切换拦掉，
    // 人只会以为"会话丢了" ✗；能确定不同则**明确拒绝**（不静默，说清两边是什么）✗
    const { sessionModeOfDir } = await import('../memory/session.js');
    const targetMode = await sessionModeOfDir(newSessionDir);
    const currentMode = this._sessionType ?? 'normal';
    if (targetMode && targetMode !== currentMode) {
      throw new Error(
        `跨模式切换被拒绝：该会话属于「${targetMode}」模式，当前是「${currentMode}」模式。`
        + `各模式的会话互不切换 —— 要进它，先用 switch_mode 切到「${targetMode}」模式，`
        + `或用 new_session { type: "${targetMode}" } 起它自己的会话。`,
      );
    }
    this.pendingSessionDir = newSessionDir;
  }

  /**
   * 应用待切换的会话（轮次边界调用）。此处才真正改 sessionDir 并重置会话态 ——
   * 此时本轮 tool_result 已全部落盘，不存在写错目录的风险。
   */
  private async applyPendingSessionSwitch(): Promise<void> {
    const next = this.pendingSessionDir;
    if (!next) return;
    this.pendingSessionDir = null;
    if (next === this.sessionDir) return;

    this.sessionDir = next;
    this.currentSummary = undefined;
    this.compressCount = 0;
    this.needsAggressiveCompress = false;
    this.inlineToolResults.clear();
    this.pendingImpactInfo = null;
    this.pendingTaskNotifications = [];
    this.pendingCompression = null;
    this.clusterService.setDeepCompressState({ original: null, restore: false });
    this.lastContextTokens = 0;
    // ⚠️ C-08（2026-10-22 修复）：图片/媒体状态必须与会话态一起清。
    // 旧实现清了上面这些却**一项也没碰 image** —— `ImageStore` 没有 clear/reset/TTL，
    // 而 `pendingImageInjections` 只在 context 阶段消费后原地清空 ⇒ 切到新会话后，
    // 上一个会话的 `img_001..N` 仍能被 `view_image` 命中（等于把旧图带进新会话）。
    this.imageStore.clear();
    this.pendingImageInjections.length = 0;
    this.pendingMediaInjections.length = 0;
    this.channelImages = null;
    // 会话类型跟随目标 session 的 meta.json（模式真源 = session type）。
    // meta 缺失（未物化的懒登记目录）按 normal 处理 —— 物化时写入的也是 normal；
    // 陪伴等模式目录一定有 meta（CompanionSessionManager.getOrCreate 落盘）。
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(next, 'meta.json'), 'utf-8')) as { type?: string };
      this._sessionType = (meta.type as SessionType) ?? 'normal';
    } catch {
      this._sessionType = 'normal';
    }
    // 重载摘要
    try {
      const persisted = await this.summaryStore.load(this.sessionDir);
      if (persisted) this.currentSummary = persisted;
    } catch {}
    // 重载权限白名单 + 档位（档位是会话级的，切会话必须跟着换，否则"在 A 会话开的
    // 完全访问"会顺延到 B 会话 —— 这正是 allowlist 注释里反复强调的越权路径）
    sessionAllowlist.load(this.sessionDir).then(data => {
      this.allowlistTools = new Set(data.allowedTools ?? []);
      this.allowedCommands = new Set(data.allowedCommands ?? []);
      this.permissionProfile = data.profile;
      this.aorRestoreNotified = false;
    }).catch(() => {});
  }

  /** 设置调度器 */
  setScheduler(scheduler: HeartbeatScheduler): void {
    this.scheduler = scheduler;
  }

  /**
   * 组装单个 Zone 的预览文本（供设置页展示真实内容，如 zone1 锚点区）。
   * 复用真实 composer 实例与其已注册的 ContextSource（skills/agents/mcp/memory），
   * 保证预览与线上组装一致。Zone 不存在或未启用 → 返回 null。
   */
  async previewContextZone(
    zoneKey: string,
  ): Promise<{ zone: string; text: string; tokens: number } | null> {
    return this.contextComposer.previewZone(zoneKey, {
      sessionDir: this.sessionDir,
      cwd: process.cwd(),
      timestamp: formatTimestamp(),
      maxContextTokens: this.maxContextTokens,
      tools: [],
      history: [],
      userInput: '',
    });
  }

  /** 陪伴模式：从 JSONL 移除本轮工具调用完整回合（B2 拆出至 loop-session.ts） */
  private async removeLastRoundFromJsonl(): Promise<void> {
    return removeLastRoundFromJsonl(this.sessionDir);
  }

  /** 模式回合清理：工具调用轮整轮抹除（Router.onPostTurn 经此调用；B2 拆出至 loop-session.ts） */
  async eraseLastToolRoundJsonl(): Promise<void> {
    return eraseLastToolRoundJsonl(this.sessionDir);
  }

  /** 模式回合清理：定时任务触发词+工具链移除，保留模型自然回复（B2 拆出至 loop-session.ts） */
  async removeTaskTriggerJsonl(): Promise<void> {
    return removeTaskTriggerJsonl(this.sessionDir);
  }


  /**
   * 本渠道标识（渠道级模式隔离的 key）。
   * 首次访问（必然发生在 session 被切换**之前**）时惰性确定并缓存 —— sessionDir 会随
   * 陪伴切换改变，必须在切换前锁定，否则渠道会漂移（例如切到陪伴目录后推导不出前缀）。
   */
  private _channelKey: string | null = null;
  get channelKey(): string {
    if (!this._channelKey) this._channelKey = channelKeyOf(this.sessionDir);
    return this._channelKey;
  }

  /**
   * 同步 Router 到当前会话类型（模式真源 = session type，见 _sessionType）。
   * 每轮 runTurn 开头调用。传 target 时显式切到指定模式（切模式 = 切对应类型的 session，
   * 由目标 Router 的 onActivate 完成）；不传则跟随当前 session type（恢复/新建后的首次对齐）。
   */
  async syncRouter(target?: string): Promise<void> {
    const name = target ?? this._sessionType ?? 'normal';
    const targetRouter = getRouterByName(name);
    // 未注册类型（如插件自定义 session type）→ 保持当前 Router 不动
    if (!targetRouter || this.activeRouter?.name === targetRouter.name) return;

    // ── 原子切换（2026-10-16）──────────────────────────────────────
    // onActivate 内部会切 session，而跨模式闸门（switchSession）可能**明确拒绝**。
    // 原实现先提交 Router/_sessionType 再 await onActivate ⇒ 一旦 onActivate 抛错，
    // Loop 就永久停在「模式已翻、会话却属旧模式」的不一致态。实测后果：UI 侧
    // companion.get 恒报 active=true（桌面壳正常会话的主界面显示「陪伴会话进行中」）。
    // ⇒ 失败必须回滚这两个字段，让被拒的切换退化成 no-op —— 与闸门自身判据一致
    //   （宁可等价没切，也不要卡在中间态）。
    const prevRouter = this.activeRouter;
    const prevType = this._sessionType;

    // 切出旧 Router —— ⚠️ 必须先把 _sessionType 置成**目标**再调 onDeactivate：
    // onDeactivate 内部会 switchSession(目标模式的会话)，而 switchSession 的跨模式闸门用
    // currentMode = this._sessionType 判定；若此刻仍停在旧模式名，闸门会以「目标(如 normal)
    // ≠ 当前(companion)」拒绝 ⇒ 陪伴"出不来"。前置后闸门判据正确（2026-10-28 修复）。
    this._sessionType = targetRouter.name as SessionType;
    if (prevRouter) {
      try {
        await prevRouter.onDeactivate?.(this);
      } catch (err) {
        this._sessionType = prevType;   // onDeactivate 失败 → 回滚，退化成 no-op
        this.logger?.warn?.('syncRouter: onDeactivate threw — rolling back', {
          from: prevRouter.name,
          to: targetRouter.name,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    }

    // 切入新 Router（其 onActivate 负责切到对应类型的 session）
    this.activeRouter = targetRouter;
    try {
      await this.activeRouter.onActivate?.(this);
    } catch (err) {
      this.activeRouter = prevRouter;
      this._sessionType = prevType;
      if (prevRouter) {
        // 尽力恢复旧 Router；失败只记日志，绝不掩盖原始错误
        await prevRouter.onActivate?.(this).catch((e: unknown) => {
          this.logger?.warn?.('syncRouter rollback: prevRouter.onActivate failed', {
            router: prevRouter.name,
            error: e instanceof Error ? e.message : String(e),
          });
        });
      }
      this.logger?.warn?.('syncRouter rolled back (onActivate rejected)', {
        from: prevRouter?.name ?? null,
        to: targetRouter.name,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  /**
   * 配置读取的公开窄面 —— 供模式切换等**外部编排**读少量配置（如默认模式
   * `startup.defaultMode`）。`configCenter` 是 private，外部装配拿不到；
   * 这里只开一个只读口子，不外露整个配置中心。
   */
  getConfigValue(key: string): unknown {
    return this.configCenter?.get(key);
  }

  /** 获取调度器 */
  getScheduler(): HeartbeatScheduler | null {
    return this.scheduler;
  }

  /** 添加定时任务 */
  async addScheduledTask(name: string, scheduleType: 'daily', time: string): Promise<void> {
    if (!this.scheduler) return;
    await this.scheduler.addTask(
      name,
      scheduleType,
      { time },
      { type: 'scheduled', target: name, payload: {} },
      [],
    );
  }

  /** 注入 LifecycleSupervisor，用于运行时切换 provider 时自动管理本地模型进程 */
  setLifecycleSupervisor(supervisor: LifecycleSupervisor): void {
    this.lifecycleSupervisor = supervisor;
  }

  /** 注入工具包注册表（在 factory.ts 中紧接 AgentLoop 创建后调用）。
   *  必须同步 stageServices —— 否则 context 阶段 ctx.get('bundleRegistry')
   *  拿到构造时捕获的 undefined，工具包过滤整体失效（全量工具暴露）。 */
  setBundleRegistry(registry: ToolBundleRegistry): void {
    this.bundleRegistry = registry;
    this.stageServices.set('bundleRegistry', registry);
  }

  /** 运行时替换 outputHandler（用于 server 模式按请求切换流式输出）；askUserHandler 同步跟随。
   *  同步 stageServices —— 否则 context 阶段 ctx.get('outputHandler') 仍指向构造时旧 handler，
   *  压缩/状态提示会发给错误的输出目标（与 setBundleRegistry 同类问题）。 */
  setOutputHandler(handler: OutputHandler): void {
    this.outputHandler = handler;
    // 同构造路径：显式 bind，保证摘取后的 handler 裸调用不丢 this（见构造处注释）
    this.askUserHandler = handler.onAskUser
      ? (handler.onAskUser.bind(handler) as (questions: AskUserQuestion[]) => Promise<string>)
      : null;
    this.stageServices.set('outputHandler', handler);
  }

  /** 当前 loop 的用户交互 handler（ask_user 工具注入点：按实例而非全局单例） */
  getAskUserHandler(): ((questions: AskUserQuestion[]) => Promise<string>) | null {
    return this.askUserHandler;
  }

  /**
   * say 工具提交入口：校验 → 暂存交付正文 → 置回合结束标志。
   * 落盘与屏显**不在这里**做（2026-09-18 实测修正）：此刻 tool_result 尚未写入
   * （loop-tools 在工具返回后才追加），若现在 append assistant 文本，历史尾部会
   * 停在 user(tool_result)，用户下一条消息即构成"连续 user"、被严格厂商整请求拒绝。
   * 故正文暂存到 sayPendingContent，由 takeSayStatus() 在 tool_result 之后统一落盘 + 屏显。
   *
   * 为什么最终仍要落成 assistant 消息（而非只留工具形态）：
   *   - 压缩 Phase 4 的规则裁剪（trimToolResults / dedup / truncateLargeToolCalls）
   *     只作用于 tool 消息，assistant 文本不受影响
   *   - 摘要输入里自然语言比 [ToolUse] JSON 形态更不易被略写
   *   - 历史尾部以 assistant 文本收尾（延后落盘后成立），避免"连续 user 消息"
   * 返回 ok=false 时由工具层抛错 → is_error → loop 自动续轮让模型重写。
   */
  async submitSay(
    content: string,
    voice?: import('../tools/say.js').SayVoiceOptions,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    // goal 模式下 say / deliver 都是「宣布完成/结束回合」的逃逸口：工具过滤只是第一道门，
    // 这里再兜一层 —— 同批 enter_goal+say、plan_execute 内部裸执行 say 都能绕过过滤。
    if (this.goalState?.active) {
      return {
        ok: false,
        error: 'goal 模式下不能使用 say。请继续工作，达成后调用 finish_goal 提交 evidence 与 conclusion；需要中止请用 exit_goal。',
      };
    }
    const text = (content ?? '').trim();
    if (!text) return this.noteOutputFailure('say');
    // say = 「说话」：只排队等落盘 + 播报，**不置回合结束标志**（2026-10-25 拆分）。
    // 说完还能继续调用别的工具接着干活 —— 这也是它与 deliver 的唯一分界线。
    this.pendingOutputs.push({ kind: 'say', content: text, voice });

    // ⚠️ 后台直通（2026-10-30 真机实测的最终根因）：
    //    没有活跃回合时，入队后**没人会来消费** —— takeSayStatus 只在回合结束时调用。
    //    watch / automation 触发的 say 会永远躺在队列里：工具返回 ok，
    //    却既没有声音、对话里也看不到那句话。所以这里当场消费掉。
    if (!this.turnActive) {
      await this.takeSayStatus();
    }
    return { ok: true };
  }

  /**
   * deliver 工具提交入口：校验 → 排队交付正文 → **置回合结束标志**。
   * 落盘 / 屏显与 say 共用 takeSayStatus()（同样延后到 tool_result 之后，
   * 理由见该方法注释：否则历史尾部停在 user(tool_result)，下一条用户消息
   * 就构成"连续 user"、被严格厂商整请求拒绝）。
   *
   * 与 say 的差异只有两点：① 置 sayStatus='submitted' ⇒ finalize 判停；
   * ② 不触发语音播报（长文念出来没人听，交付物是给人读的）。
   */
  async submitDeliver(
    content: string,
    title?: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.goalState?.active) {
      return {
        ok: false,
        error: 'goal 模式下不能使用 deliver。请继续工作，达成后调用 finish_goal 提交 evidence 与 conclusion；需要中止请用 exit_goal。',
      };
    }
    const text = (content ?? '').trim();
    if (!text) return this.noteOutputFailure('deliver');
    this.pendingOutputs.push({ kind: 'deliver', content: text, title });
    // ⚠️ 2026-11-06 定调（孑遗）：**交付是否等于结束，取决于模式** —— 但判定权不在本方法里。
    //    · 普通模式：没有 end_turn-block 策略（policies 为空）⇒ finalize 判停 ⇒ 回合结束。
    //    · 自主模式：'say_submitted' 不在 exit-policy 的白名单 ⇒ 被拦 ⇒ 回合继续，
    //      内容照常送出，但**要停必须显式 suspend**。
    //   所以这里只置 sayStatus，**绝不自己挂 pendingSuspend**。
    //   （曾短暂实现成"自主模式下默认挂 {kind:'user'}" —— 那是错的：它仍然是回合结束，
    //     只是换了个理由；用户要的是回合本身不结束。）
    this.sayStatus = 'submitted';   // 全场唯一置停的入口
    return { ok: true };
  }

  /**
   * suspend 的落点（2026-11-02 · 自主模式 P2）。
   *
   * 与 submitDeliver 的分工：
   *   deliver → 置 sayStatus      → finalize 判停，stopReason = 'end_turn'（收工，等人来）
   *   suspend → 置 suspendStatus  → finalize 判停，stopReason = 'suspended'（挂起，等条件）
   *
   * ⚠️ 两者都让回合停下来，但 stopReason **必须不同** —— 上层靠它决定
   *    「去 arm 唤醒条件」还是「就等人说话」。混成一个，自主模式等于没做。
   *
   * 条件落盘不交给工具做：`<sessionDir>/suspend.json` 的路径是 loop 的私有知识，
   * 工具层不该认识它（与 say/deliver 的 pendingOutputs 同一取舍）。
   */
  async submitSuspend(
    payload: import('../tools/suspend.js').SuspendPayload,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    // goal 模式下不许挂起：否则就成了绕过验收官的后门（"我不干了，我去睡"）。
    // goal 的唯一合法出口是 finish_goal（过审）或 exit_goal（主动解除）。
    if (this.goalState?.active) {
      return {
        ok: false,
        error: 'goal 模式下不能 suspend：目标未达成前不许停。继续工作并在达成后调用 finish_goal，或 exit_goal 主动解除。',
      };
    }
    if (!payload?.until?.kind) {
      return { ok: false, error: 'suspend 需要 until.kind（如 "user" / "file" / "time"）。' };
    }
    this.pendingSuspend = payload;
    this.suspendStatus = 'suspended';
    return { ok: true };
  }

  /**
   * 消费挂起登记（回合收尾调用一次，消费即重置）。
   *
   * P2 只做「把状态交给 finalize 判停」这一件事；**条件落盘与 arm 属于 P3**
   * （复用 automation/store.ts 的读盘→逐条校验→装填模式）。
   * 这里先把 pendingSuspend 取出来 —— 落盘接上时只改此方法内部，调用点不动。
   */
  private takeSuspendStatus(): 'suspended' | undefined {
    const pending = this.pendingSuspend;
    const status = this.suspendStatus ?? undefined;
    this.pendingSuspend = null;
    this.suspendStatus = null;
    if (status === 'suspended' && pending) {
      // P3：落盘 <sessionDir>/suspend.json —— 跨进程重启后条件还在。
      // 没这一步，"睡下去"只在进程活着时成立，重启即失忆。
      // 落盘失败**不阻断**回合收尾（这时本来就该结束了），但必须留痕 ——
      // 否则就是"以为挂上了，重启后什么都没有"。
      const persisted = saveSuspendState(this.sessionDir, pending);
      this.logger?.info?.('suspend: 本轮以挂起结束，等待条件', {
        kind: pending.until.kind,
        note: pending.note ?? pending.until.note,
        persisted,
      });
      if (!persisted) {
        this.logger?.warn?.('suspend: 条件落盘失败 —— 重启后该条件会丢', {
          kind: pending.until.kind,
        });
      }
      // P4：挂上定时唤醒器（只有给了 afterMs 才挂）
      this.armSuspendTimer(pending);
    }
    return status;
  }

  /** 挂起后挂唤醒器：定时走 `suspendTimer`，条件走 WatchService（P5）。 */
  private armSuspendTimer(pending: import('../tools/suspend.js').SuspendPayload): void {
    this.clearSuspendTimer();
    const ms = pending.until.afterMs;
    if (!ms || ms <= 0) {
      // ⚠️ 2026-11-05 加护栏（实测事故）：kind='time' 却拿不到 afterMs ⇒ 根本没法定时。
      //    以前会静默掉进 armSuspendWatch，而 WatchService **不支持 'time'**，那边
      //    start() 抛错被 catch 吞掉（只留一条 warn）⇒ 现象是「已挂起（等待：60 秒）」
      //    然后永远不醒 —— 最难查的一类 bug。
      //    根因：afterMs 被写进了 spec（工具描述曾这么教），已在 parseSuspendUntil 里兼容提升；
      //    这里再兜一道：宁可不 arm 并明确留痕，也不要静默失败。
      if (pending.until.kind === 'time') {
        this.logger?.warn?.('suspend: kind=time 但缺少 afterMs —— 无法定时唤醒', {
          until: pending.until,
        });
        return;
      }
      // 没给兜底时间 ⇒ 交给 WatchService 按条件轮询（file / ui_region / process / port / http）
      this.armSuspendWatch(pending);
      return;
    }
    // 2026-11-04 第三步：不再自己起 setTimeout，交给进程级调度器统一管。
    // 好处：全进程只有一个 tick，将来做优先级 / 并发上限 / 用户说话时让路，
    //       都只需要改 auto-supervisor 一处，而不是改 N 个 loop。
    this.suspendArmed = true;
    scheduleWake(this.autoWakeKey, ms, () => {
      this.suspendArmed = false;
      this.onSuspendTimerFire(pending);
    });
    this.logger?.info?.('suspend: 已挂定时唤醒', { afterMs: ms, kind: pending.until.kind });
  }

  /**
   * 按条件挂监控（P5，2026-11-04）：走全局 WatchService 单例。
   *
   * 为什么复用而不是新建：`service-instance.ts` 里已经挂了 `onWatchEvent → wakeOwner`，
   * 以及 tool-links 派发 —— 再起一套会重复采样、watchId 也冲突。
   *
   * ⚠️ 刻意**不传 owner**：传了会被 `wakeOwner` 按 owner 再 runPrompt 一次，
   *    与我们自己的 `run()` 撞车（两轮抢同一会话）。这里只用自己的订阅。
   */
  private armSuspendWatch(pending: import('../tools/suspend.js').SuspendPayload): void {
    const kind = pending.until.kind;
    if (kind === 'user') return; // 合法静默：只等用户说话，不挂任何监控
    try {
      const spec = {
        kind,
        ...(pending.until.spec ?? {}),
      } as unknown as import('../watch/types.js').WatchSpec;
      const info = getWatchService().start(spec, { once: true, note: pending.until.note });
      const unsub = onWatchEvent((event) => {
        if (event.watchId !== info.watchId) return;
        unsub();
        this.suspendWatch = null;
        this.onSuspendTimerFire(pending);
      });
      this.suspendWatch = { watchId: info.watchId, unsub };
      this.logger?.info?.('suspend: 已挂条件监控', { kind, watchId: info.watchId });
    } catch (err) {
      // 未知 kind / probe 构造失败：留痕即可，不阻断收尾（这条回合本来就要结束）
      this.logger?.warn?.('suspend: 条件监控挂载失败', { kind, error: (err as Error).message });
    }
  }

  private clearSuspendTimer(): void {
    if (this.suspendWatch) {
      this.suspendWatch.unsub();
      this.suspendWatch = null;
    }
    if (this.suspendArmed) {
      cancelWake(this.autoWakeKey);
      this.suspendArmed = false;
    }
  }

  /**
   * 定时到点：**先过预算闸，再自唤醒**。
   *
   * 顺序不能反：先 record 再检查等于"先花了钱再看余额"。
   * 被闸门拒绝时**不做任何事**（不重新挂定时器 —— 静默时段里反复重挂是无意义的唤醒风暴）。
   */
  private onSuspendTimerFire(pending: import('../tools/suspend.js').SuspendPayload): void {
    const decision = this.autoBudget.canWake();
    if (!decision.ok) {
      this.logger?.warn?.('auto-wake: 预算闸门拒绝本次自主唤醒', {
        reason: decision.reason,
        usedThisHour: decision.usedThisHour,
        usedToday: decision.usedToday,
      });
      return;
    }
    this.autoBudget.record();
    clearSuspendState(this.sessionDir);
    const note = pending.note ?? pending.until.note ?? pending.until.kind;
    this.logger?.info?.('auto-wake: 自主唤醒', {
      note,
      usedThisHour: decision.usedThisHour + 1,
      usedToday: decision.usedToday + 1,
    });
    // ── 唤醒 prompt（2026-11-05 孑遗定稿）─────────────────────────────────
    // 措辞刻意做成「又醒来了 / 没有就继续等着了」：把"醒来"说成**常态**而不是事件。
    // 原措辞「你之前挂起的条件已到期。请判断是否需要行动」隐含"每次醒来都得交点什么"，
    // 会把 agent 推向「为证明自己没空转而制造行动」（改注释 / 挪文件 / 写没人要的报告）
    // —— 那比安静地睡危险得多，因为留痕。醒来判断"没事"、继续挂起，是**正确结局**。
    // 末尾的挂起条件必须保留：不给 note，模型不知道自己在等什么，只能瞎猜或乱动。
    void this.run(
      `又醒来了，有需要处理的事情？没有就继续等着了。（挂起条件：${note}）`,
    ).catch((err: unknown) => {
      this.logger?.warn?.('auto-wake: 唤醒回合失败', { error: (err as Error).message });
    });
  }

  /**
   * 空内容统一失败计数（say / deliver 共用）。
   * 为什么要独立设限：工具调用失败时 toolCalled 仍为 true，会重置 idleTurnCount
   * 使空转兜底失效，只能靠 maxTurns —— 故此处独立设 3 次上限，超限强制收尾。
   */
  private noteOutputFailure(tool: 'say' | 'deliver'): { ok: false; error: string } {
    this.sayFailureCount++;
    if (this.sayFailureCount >= 3) {
      this.sayStatus = 'aborted';
      return {
        ok: false,
        error: `${tool} 连续 ${this.sayFailureCount} 次内容为空。本回合已结束，请在下一条消息里重新汇报。`,
      };
    }
    return {
      ok: false,
      error: `${tool} 的 content 不能为空：请把要输出的正文写进 content 后重新调用。`,
    };
  }

  /**
   * 消费本回合输出队列（预填进 TurnState；消费即重置，供每回合独立判定）。
   *
   * 顺序要点：本方法在工具执行（含 tool_result 落盘）之后、finalize 之前被调用，
   * 因此正文的落盘与屏显放在这里 —— 历史才会以 assistant 文本收尾，
   * 而不是停在 user(tool_result)（否则用户下一条消息构成"连续 user"）。
   *
   * 返回值只表达 deliver 的结局：say「说话」不参与判停（2026-10-25）。
   */
  private async takeSayStatus(): Promise<'submitted' | 'aborted' | undefined> {
    const status = this.sayStatus;
    const pending = this.pendingOutputs;
    this.sayStatus = null;
    this.pendingOutputs = [];
    this.sayFailureCount = 0;

    // 按调用顺序逐条落盘：一次回合内可能说了好几句、最后交付一次。
    // 每条都 append 成独立 assistant 消息（顺序即我说话的顺序）。
    for (const item of pending) {
      try {
        await this.conversationStore.append(this.sessionDir, {
          role: 'assistant',
          content: [{ type: 'text', text: item.content }],
        });
      } catch (err) {
        // 落盘失败不阻断输出（屏显仍应发生），但记下便于排查
        this.logger?.warn?.('takeSayStatus: append assistant message failed', {
          error: (err as Error).message,
        });
      }
      // 走专用通道（onSay）：UI 可据此把「说/交付」与流式文本分开渲染；
      // 未实现 onSay 的渠道回退 onText，保持兼容。
      // kind/title 必须一起带出去：只说"这是输出"的话，UI 无法把过程插话
      // 与收尾交付分开（2026-11-24）。
      if (this.outputHandler?.onSay) {
        this.outputHandler.onSay(item.content, {
          kind: item.kind,
          ...(item.title ? { title: item.title } : {}),
        });
      } else this.outputHandler?.onText?.(item.content);
      // 只有 say 说话才播报；deliver 交付不朗读（2026-10-25）。
      // 语音能力由 say-voice 插件注入：串行排队 + 失败静默，绝不阻塞回合收尾。
      if (item.kind === 'say') {
        this.sayVoice?.onSayDelivered(
          item.content,
          item.voice ?? {},
          (type, payload) => this.emitUiEvent(type, payload),
        );
      }
    }

    return status ?? undefined;
  }

  // ── goal 模式（2026-10-10：只改出口 —— 不达成目标不退出 LOOP）────────────────
  // 说明：judgments 全在 ./goal.ts（纯函数 + 落盘）；这里只做接线与副作用。

  /** 装配方注入审查官实现（agent-assembly 构造；未注入 → 视为审查不可用） */
  setGoalReviewer(fn: (req: GoalReviewRequest) => Promise<GoalReviewResult>): void {
    this.goalReviewer = fn;
  }

  // ── 执行档位（permission profile，2026-10-24）──────────────────────
  // 与 goal 同属"会话级模式"，所以放在一起：两者都是"这个会话按什么规则干活"，
  // 都随 <sessionDir> 落盘，都由 UI 的模式菜单统一切换。

  /** 当前档位（WebUI 模式菜单 / state 快照读取） */
  getPermissionProfile(): PermissionProfile {
    return this.permissionProfile;
  }

  /**
   * 切换档位。**唯一写入口** —— 权限条的 'aor' 应答、TUI、WebUI 全走这里，
   * 权限状态只有这一份（历史上 AOR 与白名单各存一份打过架，才收拢成单写入口）。
   *
   * 副作用：落盘（session 级）+ 发一条 status（切到 full 用 warn 级，因为它是"从此不再问"）。
   */
  setPermissionProfile(profile: PermissionProfile): PermissionProfile {
    const next = normalizePermissionProfile(profile);
    if (next === this.permissionProfile) return next;
    const prev = this.permissionProfile;
    this.permissionProfile = next;
    // 用户自己切到 full ⇒ 不必再补"你还在全放行"的恢复提示（那是给重启后失忆场景的）
    if (next === 'full') this.aorRestoreNotified = true;
    void sessionAllowlist.setProfile(this.sessionDir, next).catch(() => {});
    this.outputHandler?.onStatus?.(
      `权限档位：${PERMISSION_PROFILE_LABELS[prev]} → ${PERMISSION_PROFILE_LABELS[next]}`,
      next === 'full' ? 'warn' : 'info',
    );
    return next;
  }

  /** 当前 goal 状态（未激活 → null）。装配侧过滤 / UI 查询用。 */
  getGoalState(): GoalState | null {
    return this.goalState?.active ? this.goalState : null;
  }

  /**
   * 出口策略的工具过滤器（装配侧注入 context 阶段；与执行侧 isToolAllowedForExecution
   * **同源**，两处必须走同一套谓词）。
   *
   * P1（2026-11-02）：原实现是硬编码 goal 黑名单，现改为按**当前启用的策略链**裁决。
   * 行为等价：没有策略时不碰工具表；goal 激活时与旧实现完全一致。
   */
  filterToolsForGoal(defs: ToolDefinition[]): ToolDefinition[] {
    const policies = this.activeExitPolicies();
    if (policies.length === 0) return defs;

    // 1) 剔除被任一策略 forbid 的（forbid 压过 force，见 exit-policy.resolveToolVerdict）
    const kept = defs.filter((d) => resolveToolVerdict(policies, d.name) !== 'forbid');

    // 2) 补回被策略 force、但不在当前表里的（goal 的 finish_goal / exit_goal：
    //    不补就是「进得去、出不来」—— 这行是那条老坑的防线，别删）
    const have = new Set(kept.map((d) => d.name));
    for (const name of GOAL_FORCED_VISIBLE_TOOLS) {
      if (have.has(name)) continue;
      if (resolveToolVerdict(policies, name) !== 'force') continue;
      const forced = this.toolRegistry.getToolDefinitions().find((d) => d.name === name);
      if (forced) {
        kept.push(forced);
        have.add(name);
      }
    }
    return kept;
  }

  /** 进入 goal 模式（/goal 命令 或 enter_goal 工具）。已在 goal → 返回错误（防借此重设目标）。 */
  enterGoal(
    objective: string,
    by: 'user' | 'agent',
  ): { ok: true; note: string } | { ok: false; error: string } {
    const obj = (objective ?? '').trim();
    if (!obj) return { ok: false, error: 'objective（目标）不能为空。' };
    if (this.goalState?.active) {
      return {
        ok: false,
        error: `已在 goal 模式下（目标：${this.goalState.objective}）。如需换目标，先解除（/goal off）。`,
      };
    }
    this.goalState = createGoalState(obj, by);
    saveGoalState(this.sessionDir, this.goalState);
    return {
      ok: true,
      note:
        `已进入 goal 模式。目标：${obj}\n` +
        '达成之前不会结束回合：say 等「宣布完成 / 换环境」类工具已禁用。' +
        '达成后调用 finish_goal 提交 evidence（可核验的证据）与 conclusion（结论），由审查子 agent 验收。',
    };
  }

  /**
   * 解除 goal 模式。三条来路：用户要求（TUI `/goal off` → exit_goal 工具）、
   * 验收通过（submitGoal 内部）、预算触顶（applyGoalGate 内部）。返回是否确有解除动作。
   *
   * 注意：**用户来路必须始终可达** —— goal 模式废掉了默认出口，若这里也不通，
   * 用户就被锁在自己的目标里了。这也是 exit_goal 进 GOAL_FORCED_VISIBLE_TOOLS 的原因。
   */
  exitGoal(reason: string): boolean {
    if (!this.goalState?.active) return false;
    this.goalState = null;
    saveGoalState(this.sessionDir, null);
    this.outputHandler?.onStatus?.(`goal 模式已解除（${reason}）`, 'info');
    return true;
  }

  /** 消费 goal 状态（预填进 TurnState；消费即重置），语义与 takeSayStatus 对齐 */
  private takeGoalStatus(): 'achieved' | undefined {
    const s = this.goalStatus;
    this.goalStatus = null;
    return s ?? undefined;
  }

  /**
   * finish_goal 提交入口：跑审查子 agent →
   *   通过   → 置 goalStatus='achieved'（finalize 判停），并把 conclusion 交付用户；
   *   不通过 → 返回理由（工具层抛错 → is_error → 主 agent 继续）。
   *
   * 审查不可用（未注入 / 抛错）→ **自动重试 1 次**；仍不可用则**退出 goal 但不算通过**：
   * 不置 goalStatus（绝不写 'goal_achieved'），只解除 goalState，并向工具返回「退出 + 未审查」
   * （2026-10-10 用户要求）。这样既不会把 agent 永久锁死，也绝不假装成通过。
   */
  async submitGoal(
    evidence: string,
    conclusion: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!this.goalState?.active) {
      return { ok: false, error: '当前不在 goal 模式下，无需 finish_goal；直接 say 交付即可。' };
    }
    const ev = (evidence ?? '').trim();
    const cc = (conclusion ?? '').trim();
    if (!ev) {
      return { ok: false, error: 'evidence（证据）不能为空：请给出可核验的证据（命令+输出 / 文件路径 / 测试结果）。' };
    }
    if (!cc) return { ok: false, error: 'conclusion（结论）不能为空：请写清目标已如何达成。' };

    // 审查次数硬上限：此前 reviewAttempts 只增不减，唯一比较它的 decideGoalGate
    // 在正常出口上到不了 —— 预算等于没有。这里在提交入口直接兑现。
    if (this.goalState.reviewAttempts >= DEFAULT_GOAL_BUDGET.maxReviews) {
      this.exitGoal('审查次数触顶');
      return {
        ok: false,
        error:
          `finish_goal 提交次数已达上限（${DEFAULT_GOAL_BUDGET.maxReviews} 次），goal 模式已解除。` +
          '请向用户如实说明当前进度与卡点；如需继续，重新进入 goal 或直接交付。',
      };
    }

    const attempt = this.goalState.reviewAttempts + 1;
    this.goalState.reviewAttempts = attempt;
    saveGoalState(this.sessionDir, this.goalState);

    const req: GoalReviewRequest = {
      objective: this.goalState.objective,
      evidence: ev,
      conclusion: cc,
      attempt,
    };
    let result = await this.runGoalReview(req);
    if (result.verdict === 'unavailable') {
      result = await this.runGoalReview(req); // 自动重试 1 次
    }

    // ── 硬门兜底（2026-10-10 实测缺陷修复：目标未达成却被放行）──────────────
    // 审查官即使判 pass，只要没确认「目标已达成」（objectiveAchieved !== true），
    // 一律按不通过处理。缺了这道机器可断言的闸，「诚实的负面报告」就能绕过出口 ——
    // 因为证据确实支持「目标未达成」这个结论（判据写错在「证据是否支持结论」）。
    // 详见 goal.ts 的 GoalReviewResult 与 agents/goal-reviewer.ts 文件头。
    if (result.verdict === 'pass' && result.objectiveAchieved !== true) {
      result = {
        verdict: 'fail',
        reason: `审查官未确认目标已达成（objective_achieved ≠ true）。${result.reason}`,
      };
    }

    // ── 审查通过：放行退出（交付结论 + 置 goalStatus 让 finalize 判停）──
    if (result.verdict === 'pass') {
      await this.conversationStore.append(this.sessionDir, {
        role: 'assistant',
        content: [{ type: 'text', text: cc }],
      }).catch(() => {});
      if (this.outputHandler?.onSay) this.outputHandler.onSay(cc, { kind: 'deliver' });
      else this.outputHandler?.onText?.(cc);
      this.outputHandler?.onStatus?.(`goal 验收通过：${result.reason || 'ok'}`, 'info');
      this.goalStatus = 'achieved';
      this.goalState = null;
      saveGoalState(this.sessionDir, null);
      return { ok: true };
    }

    // ── 审查**不可用**：退出 goal，但**不算通过**（2026-10-10 用户要求）──
    // 出问题时要明确返回「退出 + 未审查」这类东西，绝不假装 'ok' / 通过。
    // 实现要点：**不置 goalStatus** —— 那是"验收通过"专用的判停路径；只解除 goalState。
    // 效果：本回合照常继续（toolCalled=true），agent 看到这条结果后用 say 如实交付，
    // 出口回到普通 end_turn。这样事件流里也不会出现假的 'goal_achieved'。
    if (result.verdict === 'unavailable') {
      this.exitGoal(`审查服务不可用：${result.reason}`);
      this.outputHandler?.onStatus?.(`goal 退出（未审查）：${result.reason}`, 'warn');
      return {
        ok: false,
        error:
          `【goal 已退出 · **未审查**】审查服务不可用（${result.reason}），自动重试 1 次仍失败。\n` +
          'goal 模式已解除，本次提交**没有经过审查、不等于通过**。不要重试 finish_goal。\n' +
          '请直接用 say 把结论与证据如实交付给用户，并明确说明「未经审查」。',
      };
    }

    // fail：把审查意见带回给主 agent，继续干活
    this.goalState.lastRejection = result.reason;
    saveGoalState(this.sessionDir, this.goalState);
    this.outputHandler?.onStatus?.(`goal 审查不通过：${result.reason}`, 'warn');
    return {
      ok: false,
      error: `审查不通过：${result.reason}\n请据此补齐证据 / 修正结论后再次调用 finish_goal。`,
    };
  }

  /** 调一次审查官（未注入 → unavailable） */
  private async runGoalReview(req: GoalReviewRequest): Promise<GoalReviewResult> {
    if (!this.goalReviewer) return { verdict: 'unavailable', reason: '审查官未注入' };
    try {
      return await this.goalReviewer(req);
    } catch (err) {
      return { verdict: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 当前生效的出口策略链。
   *
   * P1（2026-11-02）：目前只有 goal 一条 —— 与重构前"goal 未激活就原样放行"严格等价。
   * P2 之后按 `<sessionDir>/exit.json` 的 `exits` 声明装配：
   *   · **没被声明的策略不进链**，这就是"屏蔽"（旧 policy 代码一行不动）
   *   · 顺序 = 声明顺序；goal 保持在最前（它最严格，先拦）
   */
  /**
   * 出口配置的惰性缓存。
   * `undefined` = 还没读；`null` = 文件不存在/损坏（⇒ **完全不介入**，零回归）。
   * P2 阶段不做热更（改 exit.json 后需重启会话）；热更放 P4 与触发表一起。
   */
  private exitConfigCache: ExitConfig | null | undefined = undefined;

  private getExitConfig(): ExitConfig | null {
    // ① 会话级 `<sessionDir>/exit.json` 优先（允许单会话例外；文件 IO 故缓存）
    if (this.exitConfigCache === undefined) {
      this.exitConfigCache = loadExitConfig(this.sessionDir);
    }
    if (this.exitConfigCache) return this.exitConfigCache;

    // ② 全局开关（2026-11-04）：**每次读内存缓存、不落本实例缓存** ——
    //    这样任一会话点了 auto 按钮，其它会话下一次装配就立刻生效。
    //    缓存全局值会导致"只有点按钮的那个会话生效"，那正是要修的问题。
    //
    // ⚠️ 2026-11-08 收窄（QQ 渠道事故）：**持久消息渠道不继承全局 auto**。
    //    起因：auto.json 全局 enabled=true 时，QQ 会话（qq_20261108-141521-9f81）
    //    也被塞进 exits:['suspend'] ⇒ 每轮都被注入"本会话只允许 suspend 作为出口"，
    //    模型注意力全在"我得赶紧挂起"，思考完直接调工具、本轮没有正文，
    //    再叠加 llm.ts 的 thinking-only 兜底 ⇒ **内心独白被当正文发给用户**
    //    （用户实测收到「本会话只允许 suspend 出口…直接 suspend。」）。
    //
    //    语义判据：持久消息渠道（qq/feishu/clawbot，声明 persistent）是「人来找我
    //    说话」的入口，回完就该结束回合 —— 全局自主模式讲的是"我自己常驻干活"，
    //    不该外溢到别人来敲门的渠道。本地渠道（tui 声明 localDefault、webui 不声明）
    //    行为完全不变。
    //
    //    注意只排除**全局开关**：路径① 的会话级 exit.json 仍然生效 ⇒
    //    "在某消息渠道里单独开自主模式"仍可做到，只是必须显式声明。
    if (loadGlobalAuto().enabled && !this.isPersistentMessageSession()) {
      return { exits: ['suspend'], inherit: true };
    }

    // ③ 都没有 ⇒ 不介入（零回归）
    return null;
  }

  /**
   * 本会话是否属于**持久消息渠道**（人来找我说话的渠道，如 qq/feishu/clawbot）。
   *
   * 判据来自渠道自己登记的能力声明（见 session-channel.ts 的渠道能力注册表，
   * ChannelManager.register 时写入）。渠道未注册/未声明 ⇒ false（按旧行为处理 ——
   * 宁可继承全局配置，也不要因为"进程里没加载这个渠道"而悄悄改变语义）。
   */
  private isPersistentMessageSession(): boolean {
    try {
      const sid = path.basename(this.sessionDir);
      const channel = resolveChannelFromSessionId(sid);
      if (!channel) return false;
      return getChannelCapabilities(channel)?.persistent === true;
    } catch {
      return false;
    }
  }

  private activeExitPolicies(): ExitPolicy[] {
    const policies: ExitPolicy[] = [];
    if (this.goalState?.active) policies.push(createGoalExitPolicy(this.goalState));

    // 出口白名单（2026-11-02 P2 后半）：exit.json 声明"允许哪些出口"。
    // 典型自主模式配置 = { exits: ['suspend'] } ⇒ 下面这条把 end_turn 拦掉，
    // 于是"不再调用工具"不再能结束回合，唯一出口变成 suspend。
    // 文件不存在 ⇒ cfg 为 null ⇒ 不装任何拦截（老会话行为逐字不变）。
    const cfg = this.getExitConfig();
    if (cfg && !isExitAllowed(cfg, 'end_turn')) {
      policies.push(createEndTurnBlockPolicy());
    }
    return policies;
  }

  /**
   * 出口闸门链：任一策略说"继续"就继续（带预算兜底）。与验证门 / 证据门同构。
   * 判定是纯逻辑（各 policy.gate）；这里只做副作用（注入消息、累加 nudges、触顶解除）。
   *
   * P1 重构说明：原实现是硬编码 `if (!goalState?.active) return` + 直调 decideGoalGate。
   * 行为不变，只是把"goal 特例"换成"链上第一条策略"，为 suspend 等新出口腾位置。
   */
  private async applyGoalGate(
    stop: boolean,
    stopReason?: string,
  ): Promise<{ stop: boolean; stopReason?: string }> {
    const policies = this.activeExitPolicies();
    // 没有任何启用策略 → 原样放行（这正是"屏蔽"的落地形态）
    if (policies.length === 0) return { stop, stopReason };

    const result = applyExitPolicies(policies, stop, stopReason);

    // ── 副作用（policy 是纯逻辑，这些必须留在 loop 里做）──
    // 两类副作用必须分开处理：
    //   ① goal 专属 —— nudges 计数 + 落盘（只有 goal 策略带这份状态）
    //   ② 所有策略共用 —— 把 message 注入对话 + 推状态栏
    //
    // ⚠️ 2026-11-05 修 bug：以前这里写的是 `if (id !== 'goal' || !this.goalState) continue;`
    //    ⇒ `end_turn-blocked` 策略的提示语（"本会话只允许 suspend 作为出口…"）
    //    **从来没被注入过**。后果：自主模式拦下回合时，模型收不到"为什么停不下来"，
    //    只会无声地被迫续轮、换个姿势再试，最后撞 maxTurns —— 与
    //    createEndTurnBlockPolicy 注释里"必须让模型知道原因"的设计意图正好相反。
    //    现在：任何策略说"你不能停"，原因都会作为一条 user 消息回到对话里。
    for (const { id, decision } of result.decisions) {
      const msg = decision.message;
      if (!msg) continue;

      // ① goal 专属状态
      if (id === 'goal' && this.goalState) {
        this.goalState.nudges++;
        saveGoalState(this.sessionDir, this.goalState);
      }

      // ② 注入对话 + 状态栏（goal / end_turn-blocked / 未来任何策略共用）
      await this.conversationStore.append(this.sessionDir, {
        role: 'user',
        content: { type: 'text', text: msg },
      }).catch(() => {});
      this.outputHandler?.onStatus?.(msg.slice(0, 120), decision.warn ? 'warn' : 'info');
    }
    if (result.stopReason === 'goal_budget_exceeded') this.exitGoal('预算触顶');
    return { stop: result.stop, stopReason: result.stopReason };
  }

  /** 获取当前 active Provider（考虑 Router 路由） */
  getActiveProvider(): Provider {
    return this.activeProvider ?? this.provider;
  }

  /** 运行时切换 KVCache 隔离 ID（模式切换用：普通↔陪伴） */
  setActiveUserId(userId: string): void {
    const provider = this.activeProvider ?? this.provider;
    provider.setUserId?.(userId);
  }

  /** 获取当前意图簇 capability（用于簇摘要读取与历史过滤）。无意图时返回 'general'。 */
  getCurrentIntentCapability(): string {
    if (!this._currentIntent) return 'general';
    return this._currentIntent.match(/^\[(\w+)\]/)?.[1] ?? 'general';
  }

  // ── Provider 路由族（B4 拆出至 loop-provider.ts）──────────────────

  /** 构造 Provider 路由族依赖快照（可变状态经访问器现取当前值） */
  private makeProviderDeps() {
    return {
      providerRouter: this.providerRouter,
      modelRouter: this.modelRouter,
      lifecycleSupervisor: this.lifecycleSupervisor,
      configCenter: this.configCenter,
      outputHandler: this.outputHandler,
      getProvider: () => this.provider,
      getActiveProvider: () => this.getActiveProvider(),
      getLastContextTokens: () => this.lastContextTokens,
      getCurrentMaxContextTokens: () => this.maxContextTokens,
      getSessionDir: () => this.sessionDir,
    };
  }

  /** 切换 Provider 路由模式（B4 拆出至 loop-provider.ts） */
  toggleProvider(): void {
    const r = toggleProvider(this.makeProviderDeps());
    if (r?.previousProviderWasLocal !== undefined) {
      this.previousProviderWasLocal = r.previousProviderWasLocal;
    }
  }

  /** 注册新 Provider（用于 switch_provider 工具带 api_key 动态注册） */
  registerProvider(name: string, provider: Provider): void {
    this.providerRouter?.register(name, provider);
  }

  /** 切换到指定名称的 Provider（B4 拆出至 loop-provider.ts；并发经 switchQueue 串行化） */
  async switchProvider(providerName: string, model?: string): Promise<void> {
    // 串行队列：config watch 副作用（provider.*.model 变更自动切换）与显式
    // model.switch 并发到达时，旧守卫 `if (this.switchingProvider) return` 会
    // 静默丢弃后到者——UI 收到 ok 但切换丢失，状态栏停留旧模型。排队后两次
    // 切换串行执行，第二次命中同 model 时幂等（不重建，仅 setDefault + 回写）。
    const run = this.switchQueue.then(() => this.doSwitchProvider(providerName, model));
    this.switchQueue = run.catch(() => { /* 单次失败不阻断后续排队切换 */ });
    await run;
  }

  /** 切换串行队列：并发切换不再被静默丢弃（见 switchProvider） */
  private switchQueue: Promise<void> = Promise.resolve();

  private async doSwitchProvider(providerName: string, model?: string): Promise<void> {
    this.switchingProvider = true;
    try {
      const r = await switchProvider(this.makeProviderDeps(), providerName, model);
      // 回写可变状态
      this.provider = r.provider;
      this.activeProvider = undefined;
      this.orchestrator?.setProvider(r.provider);
      this.providerRouter?.setDefault(providerName);
      if (r.previousProviderWasLocal !== undefined) {
        this.previousProviderWasLocal = r.previousProviderWasLocal;
      }
      if (r.maxContextTokens !== undefined) {
        this.maxContextTokens = r.maxContextTokens;
      }
      if (r.needsCompression !== undefined) {
        this.clusterService.setNeedsCompression(r.needsCompression);
      }
      // 切换消息必须在状态回写完成后发出：UI 收到消息会立即经 state.get 刷新
      // 状态栏（getActiveProvider 读 this.activeProvider ?? this.provider），
      // 若回写前发出，刷新会读到旧 provider（竞态：状态栏停留在旧模型）。
      this.outputHandler?.onStatus?.(
        `Provider switched to ${providerName} (${r.provider.getProviderType()}/${r.provider.getModel()})`,
        'info',
      );
    } finally {
      this.switchingProvider = false;
    }
  }

  /** 从 RuntimeConfigCenter 中的配置 + 环境变量动态创建 Provider（B4 拆出） */
  private tryCreateProviderFromConfig(providerName: string): Provider | undefined {
    return tryCreateProviderFromConfig(this.makeProviderDeps(), providerName);
  }

  /** 订阅 RuntimeConfigCenter 变更，让 update_config 即时生效（B4 拆出） */
  subscribeConfig(): void {
    subscribeConfig(this.makeProviderDeps(), {
      switchProvider: (name, model) => this.switchProvider(name, model),
      setMaxTurns: (n) => { this.maxTurns = n; },
      setMaxContextTokens: (n) => { this.maxContextTokens = n; },
    });
  }

  /** 切换回自动路由模式（B4 拆出至 loop-provider.ts） */
  switchToAutoRoute(): void {
    switchToAutoRoute(this.makeProviderDeps());
  }

  /** 获取 Provider 路由信息（B4 拆出至 loop-provider.ts） */
  getProviderRoutingInfo(): { providerLabel: string; isLocal: boolean; mode: string } | null {
    return getProviderRoutingInfo(this.makeProviderDeps());
  }

  /** 运行时切换模型来源（B4 拆出至 loop-provider.ts） */
  setModelSource(role: ModelRole, source: 'main' | 'local'): void {
    setModelSource(this.makeProviderDeps(), role, source);
  }

  /** 读取模型来源配置（B4 拆出至 loop-provider.ts） */
  getModelSources(): Record<ModelRole, 'main' | 'local'> | null {
    return getModelSources(this.makeProviderDeps());
  }


  /** 定时任务触发时唤醒 Agent，自动发起一轮对话 */
  async notifyTaskFired(taskName: string): Promise<void> {
    this.pendingTaskNotifications.push({ name: taskName, firedAt: new Date().toISOString() });
    this.pendingTaskName = taskName;
    // Router 提供模式对应的提示词风格（陪伴→自然，正常→系统提示）
    await this.syncRouter();
    const prompt = this.activeRouter.getTaskPrompt(taskName);
    try {
      await this.run(prompt);
    } finally {
      this.pendingTaskName = null;
      // ⚠️ 定时任务回合**不经 message.chat RPC** ⇒ 不会自动发 message.turn_info，
      // 而 turn_start 是 llm.ts 每轮迭代都发（outputHandler.onTurnStart）⇒
      // 前端收到 turn_start 把 running 置 true 后永远等不到 turn_info 复位 ⇒
      // 会话卡「进行中」、发送键变终止、新输入进队列（2026-10-28 实报）。
      // 这里在任务回合结束后补发一次 turn_info（turn_start 的对称收尾），让 UI 复位。
      // 仅当 outputHandler 实现 onEvent（WebUI 的 ProtocolOutputHandler 有）时生效；
      // 后台 collectHandler 无 onEvent ⇒ 自动跳过（也无界面需复位）。
      try {
        this.outputHandler?.onEvent?.('message.turn_info', this.getTurnInfo(this.currentTurn ?? 0, 0));
      } catch {
        /* 通知失败不影响任务本身 */
      }
    }
  }

  /**
   * 运行一轮对话（从用户输入到 Agent 停止或调用工具后继续）
   */
  async run(userInput: string): Promise<void> {
    // 用户（或上游）主动发起回合 ⇒ 取消挂着的自主唤醒定时器（2026-11-02 P4）。
    // 不清的后果：用户正聊着，定时器到点又自起一轮 ⇒ 两轮抢同一会话，历史写乱。
    // 自主唤醒自己调 run 时定时器已被 onSuspendTimerFire 置空，这里是幂等的。
    this.clearSuspendTimer();
    // ⚠️ 2026-11-05 补：**同时清掉落盘的 suspend.json**。
    //    clearSuspendTimer() 只取消内存里的定时器/监控句柄，**不动文件** ⇒ 留下「幽灵条件」：
    //    用户中途说了一句话（本轮挂起已作废），但 suspend.json 还躺在磁盘上；
    //    下次重启时 restoreAutoMode() 仍会读到它，把一条早已不该有效的条件重新挂上、
    //    并按旧条件把我唤醒一次 —— 而我这一轮根本没打算等那个东西。
    //    语义上「用户/上游介入 ⇒ 本轮挂起作废」，所以文件也该一并清掉。
    //    幂等：自主唤醒路径（onSuspendTimerFire，L1593）本来就先清过一次，再清无害。
    clearSuspendState(this.sessionDir);
    return new Promise<void>((resolve, reject) => {
      this._runMutex = this._runMutex.then(async () => {
        // 记录本回合缓存记录起点（回合结束时据此算"本回合加权均值"）
        this.turnCacheFrom = this.cacheTurns.length;
        // 标记进入回合：后台 say 据此判断「有没有回合会来消费队列」（见 turnActive 注释）
        this.turnActive = true;
        try {
          await this._runInternal(userInput);
          resolve();
        } catch (err) {
          reject(err);
        } finally {
          this.turnActive = false;
        }
      });
    });
  }

  /**
   * 惰性会话物化（幂等）：boot() 新建分支只生成 session id 不落盘，
   * 用户首次输入到这里才补写 meta.json / session_start / stats。
   * meta.json 已存在（恢复旧 session / 已物化）则跳过。
   */
  private async materializeSessionIfNeeded(): Promise<void> {
    try {
      const pathMod = await import('node:path');
      const sid = pathMod.basename(this.sessionDir);
      // 渠道从 session id 前缀推断（注册表：内置 tui_/webui_/ui_/feishu_/clawbot_ + 插件扩展）
      const { resolveChannelFromSessionId } = await import('../session-channel.js');
      const channel = resolveChannelFromSessionId(sid);
      const { materializeLazySession } = await import('../memory/session.js');
      await materializeLazySession(this.sessionDir, {
        id: sid,
        projectKey: '',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        type: 'normal',
        channel,
      });
    } catch (err) {
      this.logger.warn('session materialize failed', { error: (err as Error).message });
    }
  }

  /**
   * run() 的内部实现，由串行化锁保护
   */
  private async _runInternal(userInput: string): Promise<void> {
    // ── 惰性会话物化（首条消息）：补齐 meta.json / session_start / stats ──
    // boot() 新建分支只生成 session id 不落盘；用户首次输入到这里才物化。
    // conversation.jsonl 由下方 append 自动创建；幂等（meta 已存在则跳过）。
    await this.materializeSessionIfNeeded();

    this.interrupted = false;
    this.abortController = new AbortController();
    // 每次用户输入重置防重复检测窗口与模式表达缓冲
    this.loopGuard.reset();
    this.activeRouter.outputProtocol?.resetTurn();
    // 钩子事件用的回合计数（在 try 外声明，catch 里 onTurnError 也能读到）
    let turnCount = 0;

    // 启动调度器
    if (this.scheduler && !this.schedulerInitialized) {
      await this.scheduler.start();
      this.schedulerInitialized = true;
    }

    // 注入待处理的定时任务通知
    if (this.pendingTaskNotifications.length > 0) {
      const notes = this.pendingTaskNotifications.splice(0);
      for (const note of notes) {
        const msg = `[Scheduled Task] "${note.name}" triggered at ${note.firedAt}.`;
        this.outputHandler?.onStatus?.(msg, 'info');
      }
    }

    // 注册 Ctrl+C 中断处理
    const onSigInt = () => {
      this.interrupted = true;
      this.abortController?.abort();
      this.outputHandler?.onStatus?.(
        'Interrupted. Press Ctrl+C again to exit.',
        'warn',
      );
    };
    process.once('SIGINT', onSigInt);

    try {
      // Load persisted summary from disk (always reload to pick up
      // updates from other loop instances sharing the same session dir)
      try {
        const persisted = await this.summaryStore.load(this.sessionDir);
        if (persisted) {
          this.currentSummary = persisted;
        }
      } catch {}

      // 0. 确保 Router 已同步——写用户消息前切换 session，避免跨 session 碎片
      await this.syncRouter();

      // 0.5 输入预处理：陪伴模式下剥离 [[旁白]] 并交给旁路（正常模式无此钩子，原样返回）
      if (this.activeRouter.transformUserInput) {
        try {
          userInput = await this.activeRouter.transformUserInput(userInput, this);
        } catch { /* 旁白处理失败则按原输入继续 */ }
      }

      // 1. 将用户输入追加到 conversation（多模态：图片/视频/音频路径检测 + 渠道预取图片）
      const activeP = this.getActiveProvider();
      const hasVision = activeP.getCapabilities?.()?.vision ?? false;
      const inputTypes = activeP.getCapabilities?.()?.inputTypes;
      const hasMediaCap = hasVision
        || (inputTypes?.includes('video') ?? false)
        || (inputTypes?.includes('audio') ?? false);
      let userContent: MessageContent | MessageContent[];
      if (hasVision && this.channelImages && this.channelImages.length > 0) {
        // 渠道预取图片（飞书/微信/HTTP 已下载为 base64）。
        // **base64 不落盘** —— 改走 pending 注入（本轮请求只读一次），盘上只留一行剥离标记，
        // 与工具图（view_media）同构 ✓
        // 依据（用户 2026-09-19 裁定）：图在到达那轮已被模型看过、描述留在它自己的回复里
        // ⇒ 没有理由持久化原图；重启后取不回也没关系，需要时请用户重发。
        for (const img of this.channelImages) {
          const imgId = this.imageStore.store(img.data, img.media_type);
          this.pendingImageInjections.push({
            imgId,
            data: img.data,
            media_type: img.media_type,
            fromChannel: true,
          });
        }
        this.channelImages = null; // 一次性消费
        userContent = { type: 'text' as const, text: userInput };
      } else if (hasMediaCap) {
        // 多模态统一管线：图片/视频/音频路径检测 → 原生或抽帧降级
        userContent = await buildUserContentWithMedia(userInput, {
          imageStore: this.imageStore,
          supportsVideo: inputTypes?.includes('video') ?? false,
          supportsAudio: inputTypes?.includes('audio') ?? false,
          videoInlineMaxBytes: this.configCenter?.get('multimodal.videoInlineMaxBytes') as number | undefined,
          videoMaxFrames: this.configCenter?.get('multimodal.videoMaxFrames') as number | undefined,
          audioInlineMaxBytes: this.configCenter?.get('multimodal.audioInlineMaxBytes') as number | undefined,
        });
      } else {
        userContent = { type: 'text' as const, text: userInput };
      }
      const userMessage: Message = {
        role: 'user',
        content: userContent,
      };
      // 纯旁白轮：旁路产出仅作瞬态触发，不落盘（不污染档案、不被误当用户消息）
      if (!this.activeRouter.ephemeralInput) {
        // ⚠️ 2026-11-07 修：「连续 user」守卫（严格厂商会**整请求拒绝**）。
        //   典型触发：restart 的续工注入走 run(msg)，此时历史尾部停在
        //   user(tool_result)（restart 工具的返回值），再 append 一条 user(text)
        //   就构成连续 user ⇒ 注入那一轮请求直接失败 ⇒ 被上层 .catch 吞掉
        //   ⇒ 现象是"restart 递的 message 没能进入 loop"。
        //   实测取证（2026-11-07 20:46）：conversation.jsonl 出现
        //     L261 user/tool_result → L262 user/text 紧邻，中间无 assistant。
        //   DeepSeek 兼容层容忍连续 user，所以平时不暴露；换成 Anthropic 就必崩。
        //   做法：若尾部已是 user，补一条 assistant 桥接打破它（合法且语义正确：
        //   "上一轮我说完了"）。成本 = 每轮多读一次 history；只在真连续时才写。
        try {
          const history = await this.conversationStore.readAll(this.sessionDir);
          if (history[history.length - 1]?.role === 'user') {
            await this.conversationStore.append(this.sessionDir, {
              role: 'assistant',
              content: [{ type: 'text', text: '（接续）' }],
            });
            this.logger?.info?.('consecutive-user guard: inserted assistant bridge', {
              sessionDir: this.sessionDir,
            });
          }
        } catch (err) {
          // 守卫失败不能阻断用户输入本身（宁可让厂商报连续 user，也不能吞掉这条消息）
          this.logger?.warn?.('consecutive-user guard failed', { error: (err as Error).message });
        }
        // 时间锚点：按概率把「这句是什么时候说的」并排写进这条消息（用户裁定 2026-09-30）。
        // 只问**入站消息** —— 工具续跑轮次即便命中也不落盘，那些时间只该留在本轮 Zone 5。
        const stamp = this.activeRouter.stampInboundMessage?.({
          sessionDir: this.sessionDir,
          timestamp: formatTimestamp(),
        });
        if (stamp) userMessage.timestamp = stamp;
        await this.conversationStore.append(this.sessionDir, userMessage);
      }

      // 记录用户输入事件（瞬态旁白触发不记录，避免与真实用户输入混淆）
      if (!this.activeRouter.ephemeralInput) {
        await this.eventStore.append(this.sessionDir, {
          type: 'user_input',
          content: userInput,
          timestamp: formatTimestamp(),
        });
      }

      // 2. 主循环：compose -> LLM -> parse -> tool -> compose
      // 总轮次上限由 session.maxTurns 控制（UI 显示为硬上限，这里兑现该语义；
      // 超长任务可经配置调高 maxTurns）。
      // LoopGuard 跟踪连续触发次数，超过上限后强制停止以防止死循环。
      let toolWasCalled = false;
      let lastResult: { stop: boolean; stopReason?: string } = { stop: false };
      // 连续空转计数（方案 B：无工具调用且不停止的轮次；flow 强制继续但模型
      // 不再推进时，避免无限空转 —— 由 LoopGuard/空转兜底双保险）
      let idleTurnCount = 0;
      const IDLE_TURN_LIMIT = 3;
      // 验证证据账本（P1-B）：作用域是**用户回合**（一次 run），不是单次 runTurn 迭代。
      // 必须放在 while 之前复位：mutation 发生在工具轮，而 stop 发生在后续的文本轮；
      // 若按迭代复位，证据门永远看不到「改了 + 想停」同时成立（结构性死代码）。
      this.turnEvidenceCount = 0;
      this.turnHadMutation = false;
      /** 本用户回合最终停止原因（由所有出口统一设置；null = 异常/未停） */
      let finalStopReason: string | null = null;
      // 输出被截断（finish_reason='length' / stop_reason='max_tokens'）后的自动续写次数。
      // 计在 loop 实例的局部变量上（不是模块级），避免多会话共享同一个计数器。
      let truncationContinues = 0;
      while (true) {
        if (this.interrupted) {
          this.outputHandler?.onStatus?.('Agent stopped by user.', 'info');
          finalStopReason = 'interrupted';
          lastResult = { stop: true, stopReason: finalStopReason };
          break;
        }

        // ── 应用待切换的会话（switch_session 登记，延迟到轮次边界）──
        // 上一轮的 tool_result 已全部落盘，此处切换不会写错目录。
        await this.applyPendingSessionSwitch();

        let result = await this.runTurn();
        turnCount++;
        lastResult = result;
        if (result.toolCalled) {
          toolWasCalled = true;
          idleTurnCount = 0; // 有工具调用 = 在推进，重置空转计数
        } else {
          idleTurnCount++; // 无工具调用：可能正常结束（stop）或 flow 强制继续
        }
        // ── 异步子Agent 结果回合内注入 ─────────────────────────
        // delegate-tool 中异步任务完成后会将结果推送到此队列。
        // 本轮迭代结束后检查：有已完成的结果→注入对话→强制继续迭代，
        // 让 LLM 在当前 turn 内拿到结果并做出反应，无需跨 turn 手动查。
        // report 已交付/中止时不注入（队列保留到下回合，避免"已汇报却又续轮"）
        if (
          this.pendingAsyncResults.length > 0
          && result.stopReason !== 'say_submitted'
          && result.stopReason !== 'say_failed'
        ) {
          const results = this.pendingAsyncResults.splice(0);
          for (const r of results) {
            const content = r.status === 'completed'
              ? `[异步子Agent ${r.handle} (${r.agentName}) 已完成]\n${r.result ?? ''}`
              : `[异步子Agent ${r.handle} (${r.agentName}) 执行失败]\n${r.error ?? ''}`;
            await this.conversationStore.append(this.sessionDir, {
              role: 'user',
              content: [{ type: 'text', text: content }],
            });
          }
          result.stop = false; // 强制继续迭代，让 LLM 看到注入的异步结果
          idleTurnCount = 0;   // 异步结果注入是推进，不是空转
        }

        // ── 输出被截断：可见提示（A） + 自动续写（B）──────────────────────────
        // 触发条件：本轮以 length / max_tokens 结束 —— 即模型回复是被「单次输出上限」
        // 从中间砍断的（finalize 已把该 reason 原样落到 stop 事件，见 stages/finalize.ts）。
        // 此前这条路径**完全静默**：用户只看到"话说到一半就停了"，也没有任何续写。
        //   A：给用户一条状态（并提示可以用 /maxoutput 调大）。
        //   B：注入"从断点继续"的指令并强制续一轮（复用上方 pendingAsyncResults 同款机制），
        //      上限 repair.truncation.maxContinue 次（默认 3）；设为 0 = 只提示、不续写。
        // 与空转兜底的关系：续写轮**没有**工具调用，若不归零会被 idleTurnCount 误杀。
        const configuredMaxContinue = this.configCenter?.get<number>('repair.truncation.maxContinue');
        const MAX_TRUNCATION_CONTINUES = typeof configuredMaxContinue === 'number'
          ? Math.max(0, Math.floor(configuredMaxContinue)) // 负数/小数归一：负数等同关掉
          : 3; // 兜底值与 defaults.ts 的 repair.truncation.maxContinue 保持一致
        const TRUNCATION_CONTINUE_PROMPT =
          '[System] Your previous message was cut off mid-way, '
          + 'so it is incomplete. Continue from exactly where it stopped — do NOT repeat what '
          + 'you already wrote (start mid-sentence if needed). If a tool call was truncated, '
          + 're-issue it with a smaller payload instead of retrying it as-is.';

        if (result.toolCalled) {
          truncationContinues = 0; // 有工具调用 = 已恢复正常推进，计数清零
        }
        // ⚠️ 2026-10-07 扩充：除「长度截断」外还必须认「流提前结束」。
        // 上游提前关连接时 compatible 族收不到 finish_reason，过去 stopReason 落空 ⇒
        // finalize 默认成 end_turn ⇒ 这条路径**完全静默**（实测：思考型模型经聚合中转时
        // 推理期静默 430s、被 idle 超时反复 abort，最终正文只出 272 字且无任何提示）。
        // 现在 compatible 会合成 STOP reason='incomplete'，此处必须一并接管 ——
        // 否则"合成 STOP"只是换了个说法的静默。
        const isLengthCut = result.stopReason === 'length' || result.stopReason === 'max_tokens';
        const isStreamCut = result.stopReason === 'incomplete';
        if (result.stop && (isLengthCut || isStreamCut)) {
          const canContinue = truncationContinues < MAX_TRUNCATION_CONTINUES;
          this.outputHandler?.onStatus?.(
            (isLengthCut
              ? `Output was cut off by the per-request limit (${result.stopReason}). `
              : `Output was cut off — the stream ended before the model finished (${result.stopReason}). `)
            + (canContinue
              ? `Asking the model to continue (${truncationContinues + 1}/${MAX_TRUNCATION_CONTINUES}). `
              : `Already continued ${truncationContinues} times — stopping here. `)
            // 只有长度截断才有"调大上限"这条出路；连接中断调 max_tokens 是白费力气。
            + (isLengthCut ? 'Raise the limit with /maxoutput if this keeps happening.' : ''),
            'warn',
          );
          if (canContinue) {
            truncationContinues++;
            await this.conversationStore.append(this.sessionDir, {
              role: 'user',
              content: [{ type: 'text', text: TRUNCATION_CONTINUE_PROMPT }],
            });
            result.stop = false;  // 强制续一轮，让模型从中断处接着说
            lastResult = result;
            idleTurnCount = 0;    // 续写不是空转
          }
        }

        // ── stop 门链：只在**真正要结束**时执行一次 ─────────────────
        // 此前 goal 门只挂在 toolCalls 分支，另两门挂在两个分支且作用域是单次迭代，
        // 导致三者在正常路径上都拿不到「mutation/pending + stop=true」的组合。
        // 现在两个分支都只返回暂定 stop，由这里在截断/异步调整之后统一过门。
        const wasTentativeStop = result.stop;
        if (result.stop) {
          result = await this.resolveStopGates(result);
          // 门把 stop 拽回继续（goal_pending / verification_pending / evidence_pending）
          // 不是空转，否则 3 次后会被 idleTurnCount 误杀。
          if (wasTentativeStop && !result.stop) idleTurnCount = 0;
        }
        lastResult = result;

        // ── 钩子：迭代结束（在门链之后，插件看到的是最终判停） ──
        // iteration = this.currentTurn（实例级全局迭代号，永不重置）。turn=turnCount 每个用户
        // 回合从 1 重来，跨回合碰撞；automation 桥（T2）的事件去重键需要唯一标识。
        await this.loopHooks.emit('beforeIterationEnd', {
          turn: turnCount,
          stop: result.stop,
          stopReason: result.stopReason,
          iteration: this.currentTurn,
        });
        await this.loopHooks.emit('onIterationEnd', {
          turn: turnCount,
          stop: result.stop,
          stopReason: result.stopReason,
          iteration: this.currentTurn,
        });

        // ── 迭代级上下文占用推送（UI 即时刷新进度条，无需等整轮结束） ──
        // 与回合级 MESSAGE_TURN_INFO 语义区分：本事件不表示回合结束。
        // 必带会话累计 token 总量：本事件比 turn_info 频繁（每轮迭代都发），
        // 若不带这两个字段，UI 侧后发的刷新会把刚渲染的总量覆盖掉（表现"时有时无"）。
        this.emitUiEvent(UI_EVENT.MESSAGE_CONTEXT_UPDATE, {
          turnCount: this.turnNumber,
          tokensUsed: this.lastContextTokens,
          totalInputTokens: this.totalInputTokens,
          totalOutputTokens: this.totalOutputTokens,
          // 命中率与上下文量**同频**逐轮刷新（看即时效果）。"本回合均值"只在回合结束时给，
          // 故此处不传 turnAvg（回合尚未成立）；显示片段同样由后端格式化。
          cacheHitRate: this.cacheTurns.at(-1)
            ? Math.round(this.cacheTurns.at(-1)!.hitRate * 10) / 10
            : undefined,
          cacheHitRateAvg: averageHitRate(this.cacheTurns),
          cacheTurnsCount: this.cacheTurns.length,
          cacheDisplay: formatCacheDisplay({
            last: this.cacheTurns.at(-1)
              ? Math.round(this.cacheTurns.at(-1)!.hitRate * 10) / 10
              : undefined,
            avg: averageHitRate(this.cacheTurns),
          }),
        });

        // 更新 stats
        await this.statsManager.increment(this.sessionDir, 'turn_count', 1);

        // ── 旁路Agent 迭代审查（每次 LLM 回复后） ──────────
        if (this.bypassManager) {
          try {
            const fullHistory: Message[] = await this.conversationStore.readAll(this.sessionDir);
            let iterAssistant = '';
            let iterUser = userInput;
            for (let i = fullHistory.length - 1; i >= 0; i--) {
              const m = fullHistory[i];
              const text = extractTextContent(m.content as any);
              if (m.role === 'assistant' && !iterAssistant && text) iterAssistant = text;
              if (m.role === 'user' && text) { iterUser = text; break; }
            }
            const iterCtx: import('../bypass/types.js').PostTurnContext = {
              userInput: iterUser,
              assistantOutput: iterAssistant,
              history: [],
              toolCallsThisTurn: this.recentToolNames ?? [],
              isLastIteration: false, // 仍在 loop 中
              failure: this.describeTurnFailure(),
            };
            this.bypassManager.postTurn(iterCtx).catch(() => {});
          } catch { /* ignore */ }
        }

        if (result.stop) {
          finalStopReason = result.stopReason ?? 'end_turn';
          lastResult = { stop: true, stopReason: finalStopReason };
          break;
        }

        // 方案 B：连续多轮无工具调用且未停止（flow 强制继续但模型不再推进）
        // → 空转兜底：强制退出，防止"无工具调用却停不下来"的死循环
        if (!result.toolCalled && idleTurnCount >= IDLE_TURN_LIMIT) {
          this.outputHandler?.onStatus?.(
            `No tool calls for ${IDLE_TURN_LIMIT} consecutive turns. Stopping to prevent idle loop.`,
            'warn',
          );
          finalStopReason = 'idle_loop';
          lastResult = { stop: true, stopReason: finalStopReason };
          break;
        }

        // 总轮次上限（session.maxTurns）：兑现 UI/配置声明的硬上限语义
        if (turnCount >= this.maxTurns) {
          this.outputHandler?.onStatus?.(
            `Reached max turns (${this.maxTurns}). Stopping to honor the configured limit.`,
            'warn',
          );
          finalStopReason = 'max_turns';
          lastResult = { stop: true, stopReason: finalStopReason };
          break;
        }

        // LoopGuard 升级检查：连续触发超过上限 → 强制停止
        if (this.loopGuard.escalated) {
          this.outputHandler?.onStatus?.(
            'LoopGuard: repeated suppression detected. Stopping to prevent infinite loop.',
            'warn',
          );
          finalStopReason = 'loop_guard';
          lastResult = { stop: true, stopReason: finalStopReason };
          break;
        }
      }

      // ── stop 事件单一写者 ───────────────────────────────────────
      // 所有会真正结束用户回合的出口都收敛到这里：正常判停、goal 预算触顶、
      // maxTurns、idle_loop、LoopGuard、用户中断。截断/异步/门链的「改判继续」
      // 都发生在写事件之前，因此一个用户回合恰好一条 stop，且 reason 是最终值。
      if (finalStopReason) {
        await appendEvent(this.sessionDir, {
          type: 'stop',
          reason: finalStopReason,
          timestamp: new Date().toISOString(),
        }).catch((err: unknown) => {
          this.logger?.warn?.('append stop event failed', {
            error: (err as Error).message,
          });
        });
      }

      // ── Post-turn cleanup（由 Router 控制）────────────────────
      // ── 钩子：回合结束（最终 postTurn / 簇消费 / 图片回收可在此挂载） ──
      await this.loopHooks.emit('onTurnEnd', {
        turn: turnCount,
        tokensUsed: this.lastContextTokens,
        stopReason: lastResult.stopReason,
        iteration: this.currentTurn, // T2：全局迭代号（见 beforeIterationEnd 处注释）
      });
      if (this.activeRouter.onPostTurn) {
        await this.activeRouter.onPostTurn(this, this.pendingTaskName, toolWasCalled);
      }

      // ── 旁路Agent postTurn：后台观察，不阻塞 ────────────────
      if (this.bypassManager) {
        // 从 jsonl 读取本轮对话（与原来 CompanionRouter.onPostTurn 一致）
        let postUserInput = userInput;
        let postAssistantOutput = '';
        try {
          const fullHistory: Message[] = await this.conversationStore.readAll(this.sessionDir);
          // 取最后一条用户消息和助手消息
          for (let i = fullHistory.length - 1; i >= 0; i--) {
            const m = fullHistory[i];
            const text = extractTextContent(m.content as any);
            if (m.role === 'assistant' && !postAssistantOutput && text) {
              postAssistantOutput = text;
            }
            if (m.role === 'user' && text) {
              postUserInput = text;
              break; // 只取最后一轮的用户消息
            }
          }
        } catch { /* ignore */ }

        const fullLineCount = await this.conversationStore.countFull(this.sessionDir).catch(() => 0);

        const postCtx: import('../bypass/types.js').PostTurnContext = {
          userInput: postUserInput,
          assistantOutput: postAssistantOutput,
          history: [],
          toolCallsThisTurn: this.recentToolNames ?? [],
          isLastIteration: true,
          sessionId: path.basename(this.sessionDir),
          fullArchiveLineCount: fullLineCount,
          failure: this.describeTurnFailure(),
        };
        this.outputHandler?.onStatus?.('bypass-start', 'info');
        await this.bypassManager.postTurn(postCtx);
        this.outputHandler?.onStatus?.('bypass-end', 'info');
        // ── 输出协议（模式槽位）：表达兜底 / UI 事件 / TTS —— 实现全在协议内。
        // 表达兜底：模型未按契约调用协议工具时，普通文本当台词呈现；
        // 合规模型（已调用工具）不受影响。 ──
        await this.activeRouter?.outputProtocol?.onTurnEnd({
          assistantOutput: postAssistantOutput,
          emitUiEvent: (type, payload) => this.emitUiEvent(type, payload),
          voice: this.modeVoice ?? null,
        });
        // 清除本轮的旁路注入缓存和意图，下一轮用户消息重新 preTurn
        this._bypassInjections = undefined;
        this._currentIntent = null;

        // 消费 orchestrator 的簇归类结果
        const orch = this.bypassManager.getAgent('orchestrator');
        if (orch && 'lastClusterAssign' in orch) {
          const ca = (orch as any).lastClusterAssign;
          if (ca) {
            // 跨 session 污染防护：仅消费当前 session 的归类
            const currentSessionId = path.basename(this.sessionDir);
            if (ca.session_id && ca.session_id !== currentSessionId) {
              (orch as any).lastClusterAssign = null;
            } else {
              await this.eventStore.append(this.sessionDir, {
                type: 'cluster_assign',
                cluster_id: ca.cluster_id,
                capability: ca.capability,
                summary: ca.summary,
                line_start: ca.line_start,
                line_end: ca.line_end,
                timestamp: new Date().toISOString(),
              });
              (orch as any).lastClusterAssign = null;

              // ── 簇标记回填：给全量归档中该簇行号范围的消息打上 _cluster_id ──
              await this.conversationStore.markCluster(
                this.sessionDir,
                ca.line_start,
                ca.line_end,
                ca.cluster_id,
              );

              // ── 分簇压缩：检查该簇是否超限 ──
              await this.maybeCompressCluster(ca.cluster_id, ca.line_start, ca.line_end, ca.capability);
            }
          }
        }

        // ── 历史回填（方案 A）：orchestrator 开启晚时，对开启前未分类历史补做归类 ──
        // 预判：已回填到 fullLineCount（即无新增历史）时跳过，避免每轮全量读文件。
        // ⚠️ 必须校验 orchestrator 已激活：getAgent 只看注册表（orchestrator 默认无条件注册），
        //    未激活时若执行 backfill 会触发阻塞 LLM 调用，拖住 loop.run 的 resolve，
        //    导致消息完成后队列续上延迟数秒。
        if (orch && this.bypassManager.isActive('orchestrator') && typeof (orch as any).backfillUnclassified === 'function') {
          const currentSessionId = path.basename(this.sessionDir);
          const backfillUpto: number = (typeof (orch as any).getBackfillUpto === 'function')
            ? (orch as any).getBackfillUpto(currentSessionId)
            : 0;
          if (fullLineCount > backfillUpto) {
            const backfills: Array<{
              cluster_id: string; capability: string; summary: string;
              line_start: number; line_end: number; session_id: string;
            }> = await (orch as any).backfillUnclassified(currentSessionId);
            for (const bf of backfills) {
              if (!bf || !bf.cluster_id) continue;
              await this.eventStore.append(this.sessionDir, {
                type: 'cluster_assign',
                cluster_id: bf.cluster_id,
                capability: bf.capability,
                summary: bf.summary,
                line_start: bf.line_start,
                line_end: bf.line_end,
                timestamp: new Date().toISOString(),
              });
              await this.conversationStore.markCluster(
                this.sessionDir,
                bf.line_start,
                bf.line_end,
                bf.cluster_id,
              );
              // 回填块也可能超预算，顺带做簇级压缩
              await this.maybeCompressCluster(bf.cluster_id, bf.line_start, bf.line_end, bf.capability);
              this.logger?.info?.(
                `[cluster] backfilled "${bf.cluster_id}" (${bf.line_start}-${bf.line_end}, ${bf.capability})`,
              );
            }
          }
        }
      }

      // 每轮结束后回收已处理图片：旧 base64 → 占位符 + 模型描述
      if (!this.interrupted) {
        this.recycleProcessedImages().catch(() => {});
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      // ── 钩子：回合异常（管道/LLM 抛错兜底通知） ──
      await this.loopHooks.emit('onTurnError', {
        turn: turnCount,
        error: error instanceof Error ? error : new Error(message),
        iteration: this.currentTurn, // T2：全局迭代号（见 beforeIterationEnd 处注释）
      }).catch(() => {});
      this.outputHandler?.onStatus?.(
        `Agent error: ${message}`,
        'error',
      );
      throw error;
    } finally {
      // 清理中断监听
      process.removeListener('SIGINT', onSigInt);
      this.abortController = null;
    }
  }

  /**
   * 挂载插件到主循环（P1 M7）。返回 disposer：dispose() = 卸载。
   * 插件可通过 ctx.aroundHook('beforeToolExecute', ...) 拦截工具执行（权限链形态）、
   * ctx.onHook('onTurnStart', ...) 观察回合，卸载时钩子随生命周期账本自动摘除。
   */
  mountPlugin(
    plugin: HyPlugin<Record<string, unknown>, LoopHooks>,
    config?: Record<string, unknown>,
  ): Promise<Disposable> {
    return this.pluginHost.mount(plugin, config).then((disposer) => {
      // 安全内核 canary：每次插件挂载后核验守卫在位（防热重载/插件拆改）
      import('../kernel/security/index.js').then(({ verifySecurityIntegrity }) => {
        verifySecurityIntegrity();
      }).catch(() => {});
      return disposer;
    });
  }

  /**
   * 运行时替换阶段服务（扩展注册表 service:* 替换点的落点）。
   * 阶段模块经 ctx.get/require 读到的服务即此表；返回 disposer 恢复注册前值。
   */
  setStageService<K extends StageServiceKey>(key: K, value: StageServiceMap[K]): Disposable {
    const had = this.stageServices.has(key);
    const previous = this.stageServices.get(key);
    this.stageServices.set(key, value);
    return {
      dispose: () => {
        if (had) this.stageServices.set(key, previous);
        else this.stageServices.delete(key);
      },
    };
  }

  /**
   * 构造阶段执行上下文（每轮新建：iteration/signal/sessionDir 取当前值）。
   * get/require 从 stageServices 服务表读取；服务键与返回值类型受
   * StageServiceMap 编译期保护（拼错键 / 取错类型立即报错）。
   */
  private makeStageCtx(): KernelStageContext {
    return {
      iteration: this.currentTurn,
      signal: this.abortController?.signal,
      get: <K extends StageServiceKey>(key: K) =>
        this.stageServices.get(key) as StageServiceMap[K] | undefined,
      require: <K extends StageServiceKey>(key: K) => {
        const v = this.stageServices.get(key);
        if (v === undefined) {
          throw new Error(`[pipeline] missing stage service "${key}"`);
        }
        return v as StageServiceMap[K];
      },
      config: <T = Record<string, unknown>>() => ({}) as T,
      logger: this.logger,
    };
  }

  /**
   * 内部方法：执行一轮 LLM 调用
   */
  private async runTurn(): Promise<{ stop: boolean; stopReason?: string; toolCalled?: boolean }> {
    this.currentTurn++;
    // ── 钩子：回合开始 ──────────────────────────────────────────
    await this.loopHooks.emit('onTurnStart', { turn: this.currentTurn });
    // 验证证据账本按**用户回合**复位，见 _runInternal 的 while 之前 —— 不能在这里复位。
    // ── 回合回滚：记录回合开始前状态 ──
    if (this.turnRecorder) {
      this.turnRecorder.startTurn(this.currentTurn).catch(err => {
        this.logger.warn('TurnRecorder startTurn failed', { error: (err as Error).message });
      });
    }
    // ── 全局陪伴模式同步 ──────────────────────────────────────────
    // 所有渠道共享同一份上下文路由。检测全局 Router 变化，
    // 自动切换当前 loop 的 sessionDir 和上下文行为。
    await this.syncRouter();

    // ── P1 M3：input 阶段（历史读入 + 输入归一化，经内核管道执行） ──
    const initState = createTurnState({
      turn: this.currentTurn,
      history: [],
      userInput: '',
      session: {
        sessionDir: this.sessionDir,
        currentSummary: this.currentSummary,
        recentToolNames: this.recentToolNames,
        activePlan: this.activePlan,
      } as SessionState,
    });
    initState.ephemeralInput = this.activeRouter.ephemeralInput ?? null;
    initState.modeName = this.activeRouter.name;
    this.stageServices.set('sessionDir', this.sessionDir);
    // ── 窗口值每轮同步（2026-10-13「统一分母」）─────────────────────────────
    // 问题：`session.maxContext` 此前只在**构造时**读一次（见构造函数「优先级」注释），
    // 而 `/context <tokens>` 改的正是这个键 ⇒ 改完触发点仍按旧窗口算；同时状态栏、
    // 压缩器各持一份独立的副本 ⇒ 分母分叉，表现为「状态栏 85% 不触发、89% 才触发」。
    // 这里按 configCenter 的**实时值**兜底同步三处：
    //   ① this.maxContextTokens —— getTurnInfo()/状态栏、强制重压缩提示读它
    //   ② stageServices('maxContextTokens') —— context 阶段的触发阈值判断读它
    //   ③ compressor.setMaxContextTokens —— 压缩预算基准
    // 放在每轮开头（与 sessionDir 同处）意味着**任何来源**的改动都自动收敛：
    // 用户 /context、model-catalog-watcher 同步、fallback 适配改写，一视同仁。
    // 只在值真的变了时才写，避免每轮无条件 set 造成无谓抖动。
    {
      const liveMaxContext = this.configCenter?.get<number>('session.maxContext');
      if (
        typeof liveMaxContext === 'number' &&
        liveMaxContext > 0 &&
        liveMaxContext !== this.maxContextTokens
      ) {
        const previousMaxContext = this.maxContextTokens;
        this.maxContextTokens = liveMaxContext;
        this.stageServices.set('maxContextTokens', liveMaxContext);
        this.compressor.setMaxContextTokens(liveMaxContext);
        this.logger.info('Max context synced from config', {
          from: previousMaxContext,
          to: liveMaxContext,
        });
      }
    }
    const st = await this.pipeline.runSlot('input', initState, this.makeStageCtx());
    const history = st.history;
    let userInputText = st.userInput;
    let stateRef: TurnState = st;
    // 纯旁白轮：模块已将瞬态输入并进 userInput 并置 null → 清空 router 上的残留
    if (st.ephemeralInput === null && initState.ephemeralInput !== null) {
      this.activeRouter.ephemeralInput = null;
    }

    // 输入归一化（userInput 提取 / 续轮判定 / 剥离 lastUser / 旁白覆盖 / 表达文本化）
    // 已下沉至 input 阶段模块，产物经 st 回传。此处保留 input 段的两个副作用：
    // 配置热更新应用 + 强制重压缩警告。
    // Apply runtime config changes if context is dirty
    if (this.configCenter && this.contextDirty) {
      const newThreshold = this.configCenter.get<number>('context.compressThreshold');
      if (newThreshold != null) {
        this.compressor.setCompressThreshold(newThreshold);
      }
      const newDepth = this.configCenter.get<number>('context.compressDepth');
      if (newDepth != null) {
        this.compressor.setCompressDepth(newDepth);
      }
      this.contextDirty = false;
    }

    // 切换到大窗口→小窗口模型后，强制全量重压缩
    if (this.clusterService.getNeedsCompression()) {
      this.outputHandler?.onStatus?.(
        `Forcing full context recompression to fit new model limit (${this.maxContextTokens.toLocaleString()})`,
        'warn',
      );
    }

    // 确定本轮实际使用的 Provider（路由决策前置，确保 compose 看到正确的 providerType）
    let activeProvider = this.provider;
    if (this.providerRouter) {
      // manual 模式（用户在 /model 显式选择、持久化在 provider.active）：直接用被
      // 钉住的实例，不走 route() 的自动路由 —— 否则启动时 defaultName 尚未设置，
      // route() 会按「medium → 优先本地」抢走用户选择，导致重启后模型静默回退。
      const routeMode = this.configCenter?.get<string>('provider.routeMode');
      if (routeMode === 'manual') {
        const pinnedName = this.configCenter?.get<string>('provider.active');
        activeProvider =
          (pinnedName ? this.providerRouter.get(pinnedName) : undefined) ??
          this.providerRouter.get('main') ??
          this.provider;
      } else {
        activeProvider = this.providerRouter.route({ complexity: 'medium' });
      }
    }

    // 主对话也是一个调用点（2026-10-01 统一，见 docs/design/model-channel-unification.md §2）：
    // 优先经**模型通道**解析（roles.chat → 通道 → provider），失败再回落上面算出的（老机制）。
    //
    // 为什么必须放在这里而不是 getActiveProvider()：本轮的 provider 是**每轮开头一次性
    // 确定**后写进 TurnState 的（llm 阶段消费 state.activeProvider），getActiveProvider()
    // 只用于显示/能力判断 —— 改那里不会改变实际发出的请求。
    //
    // 安全性：通道解析对"通道缺失/实例创建失败"内部已回落 mainProvider（即 this.provider），
    // 故默认行为与改造前**逐位等价**；差别仅在于——用户切换通道后，主对话会真正随之改变
    // （此前不会：通道的 main 与 ProviderRouter 的 main 同名却是两个独立对象）。
    const viaChannel = this.modelRouter?.getProvider('chat');
    if (viaChannel) {
      activeProvider = viaChannel;
    }

    this.activeProvider = activeProvider;

    // 一次性 fallback 通知（由 onFallback 回调写入，此处消费）
    if (this.pendingFallbackInfo) {
      this.outputHandler?.onStatus?.(
        this.pendingFallbackInfo,
        'warn',
      );
      this.pendingFallbackInfo = null;
    }

    // 一次性降级恢复通知（由 onRecover 回调写入，此处消费）
    if (this.pendingRecoverInfo) {
      this.outputHandler?.onStatus?.(
        this.pendingRecoverInfo,
        'info',
      );
      this.pendingRecoverInfo = null;
    }

    // ── P1 M6：bypass 阶段（preTurn 注入 / 意图消费 / 注入合并，经内核管道执行） ──
    stateRef = {
      ...stateRef,
      userInput: userInputText,
      bypassInjectionsCache: this._bypassInjections,
      intentLabel: this._currentIntent,
      lastContextTokens: this.lastContextTokens,
      recentToolNames: this.recentToolNames,
    };
    const bt = await this.pipeline.runSlot('bypass', stateRef, this.makeStageCtx());
    // 回读 bypass 产物与副作用
    userInputText = bt.userInput;
    this._bypassInjections = bt.bypassInjectionsCache;
    this._currentIntent = bt.intentLabel;
    stateRef = bt;

    // ── P1 M4：context 阶段（工具过滤 / effectiveHistory / 图片注入 / kb / cluster /
    //    compose / 压缩消费与触发，经内核管道执行；bypass preTurn 注入已在上面归位） ──
    stateRef = {
      ...stateRef,
      userInput: userInputText,
      summary: this.currentSummary,
      impactInfo: this.pendingImpactInfo,
      needsCompression: this.clusterService.getNeedsCompression(),
      needsAggressiveCompress: this.needsAggressiveCompress,
      pendingCompression: this.pendingCompression,
      compressCount: this.compressCount,
      lastSavedSummary: this.lastSavedSummary,
      lastContextTokens: this.lastContextTokens,
      activeProvider,
      bypassInjections: bt.bypassInjections,
      activePlan: this.activePlan,
      pendingImageInjections: this.pendingImageInjections,
      pendingMediaInjections: this.pendingMediaInjections,
    };
    this.stageServices.set('sessionDir', this.sessionDir);
    const ct = await this.pipeline.runSlot('context', stateRef, this.makeStageCtx());
    // 回读 context 产物与副作用（压缩/摘要/激进压缩标记等由模块写入 state）
    const messages = ct.messages;
    const toolDefinitions = ct.toolDefinitions;
    this.lastContextTokens = ct.lastContextTokens;
    this.clusterService.setNeedsCompression(ct.needsCompression);
    this.needsAggressiveCompress = ct.needsAggressiveCompress;
    this.pendingCompression = ct.pendingCompression;
    this.compressCount = ct.compressCount;
    this.currentSummary = ct.summary;
    this.lastSavedSummary = ct.lastSavedSummary;
    this.pendingImpactInfo = ct.impactInfo; // 已消费 → null
    this.activeProvider = activeProvider;
    // 图片/媒体注入消费：原地清空（view_image/view_media 工具持有原数组引用，重赋值会断引用）
    this.pendingImageInjections.length = 0;
    this.pendingMediaInjections.length = 0;
    stateRef = ct;

    // ── P1 M5：llm 阶段（thinking / createStream / 流消费 / 去重 / scavenge / stats /
    //    assistant 落盘，经内核管道执行；中断判定用 ctx.signal） ──
    stateRef = {
      ...stateRef,
      streamText: '',
      toolCalls: [],
      stopReason: undefined,
      cacheStats: {
        hitTokens: 0,
        missTokens: 0,
        turns: [...this.cacheTurns],
        logHits: this.logCacheHits,
      },
      inlineToolExecuted: false,
      inlineToolResults: this.inlineToolResults,
    };
    const lt = await this.pipeline.runSlot('llm', stateRef, this.makeStageCtx());
    // 回读 llm 产物与副作用
    const textParts = lt.streamText ? [lt.streamText] : [];
    const toolCalls = lt.toolCalls;
    this.cacheHitTokens = lt.cacheStats.hitTokens;
    this.cacheMissTokens = lt.cacheStats.missTokens;
    this.cacheTurns = lt.cacheStats.turns;
    this.logCacheHits = lt.cacheStats.logHits;
    this.inlineToolExecuted = lt.inlineToolExecuted;
    // 累计输入/输出 token 总量（stats 只落盘会话累计；这里维护 loop 生命周期内
    // 的真实累计，供 TUI 显示。usage 缺失（provider 不返回）时维持原值）
    if (typeof lt.usageInput === 'number' && lt.usageInput > 0) this.totalInputTokens += lt.usageInput;
    if (typeof lt.usageOutput === 'number' && lt.usageOutput > 0) this.totalOutputTokens += lt.usageOutput;
    stateRef = lt;

    // 如果有工具调用，执行工具并将结果追加到 conversation
    if (toolCalls.length > 0) {
      // ── P1 M5：tools 阶段（钩子 / recentToolNames / plan 更新 / inline flush 或 executeTools） ──
      const tt = await this.pipeline.runSlot('tools', stateRef, this.makeStageCtx());
      // 回读 tools 副作用
      this.recentToolNames = tt.recentToolNames;
      this.activePlan = tt.activePlan;
      this.inlineToolExecuted = tt.inlineToolExecuted;
      this.inlineToolResults = tt.inlineToolResults;
      stateRef = tt;

      // 工具执行完毕后，不停止，继续下一轮
      await this.checkTextLoop(textParts);
      // ── P1 M3：finalize 阶段（endTurn + 暂定 stop 判定，经内核管道执行） ──
      // report 提交/中止状态预填（消费即重置）：判停由 finalize 在 toolCalled 之前完成。
      // stop 门链与 stop 事件统一由 _runInternal 在「真正决定是否结束」时处理。
      // suspendStatus 与 sayStatus 并列传入（2026-11-02 自主模式 P2）。
      // finalize 据此给出两个**不同**的 stopReason：'suspended' vs 'say_submitted' ——
      // 上层靠它区分"挂条件睡了（该 arm 触发项）"和"收工（等人说话）"。
      const finA = await this.pipeline.runSlot('finalize', { ...stateRef, toolCalled: true, sayStatus: await this.takeSayStatus(), suspendStatus: this.takeSuspendStatus(), goalStatus: this.takeGoalStatus() }, this.makeStageCtx());
      return { stop: finA.stop, stopReason: finA.stopReason, toolCalled: finA.toolCalled };
    }

    // 没有 tool_calls —— 先检查 Flow 状态机是否仍在运行。
    // 若 flow 活跃（即使本轮 LLM 失误没调 flow_complete），不终止主循环：
    // 下一轮 Zone 5 注入 flow 状态，引导 LLM 继续推进。
    // flowRegistry 是可选服务（factory 注入，子 Agent 不传）。
    // 子 Agent 的 AgentLoop 无 flowRegistry，必须可选链，否则 undefined.getActive() 崩溃。
    const flowStillActive = this.flowRegistry?.getActive();
    await this.checkTextLoop(textParts);
    // ── P1 M3：finalize 阶段（endTurn + 暂定 stop 判定） ──
    // stop 门链与 stop 事件统一由 _runInternal 处理（与 toolCalls 分支同一个出口）。
    const finB = await this.pipeline.runSlot('finalize', { ...stateRef, flowStillActive: !!flowStillActive }, this.makeStageCtx());
    return { stop: finB.stop, stopReason: finB.stopReason, toolCalled: finB.toolCalled };
  }

  /**
   * 检测本轮文本输出是否陷入循环。
   * 在 assistant 消息和工具结果全部写入 conversation 后调用，
   * 确保反射消息位于本轮对话末尾，下一轮 compose 时 LLM 能正确感知上下文。
   */
  private async checkTextLoop(textParts: string[]): Promise<void> {
    const textLoopEnabled = this.configCenter
      ? (this.configCenter.get('repair.textLoop.enabled') as boolean)
      : true;
    if (textLoopEnabled === false || textParts.length === 0) return;

    const fullText = textParts.join('');
    const { loop, reflection } = this.loopGuard.checkTextOutput(fullText);
    if (loop && reflection) {
      const loopMsg: Message = {
        role: 'user',
        content: { type: 'text', text: reflection },
      };
      await this.conversationStore.append(this.sessionDir, loopMsg);
      this.outputHandler?.onStatus?.(reflection, 'warn');
      // 文本循环连续触发：直接标记强制 stop（与工具抑制共享 escalated 判断）
      // LoopGuard.escalated 由 guardCount 驱动，checkTextOutput 已累加
    }
  }

  /**
   * 停止门链 —— 三个门只在**真正要结束**时按固定顺序执行一次：
   *   goal（未达成→拽回 / 预算触顶放行）→ verification（预测落空）→ evidence（改而未验）。
   *
   * 为什么收口在这里：此前 goal 门只挂在 toolCalls 分支、另外两门挂在两个分支，
   * 而 toolCalls 分支的暂定 stop 恒为 false —— goal 门永远拿不到 stop=true；
   * 证据账本又按迭代复位，evidence 门也永远看不到「mutation + stop」同时成立。
   * 现在两个分支都返回暂定结果，由 driver 在截断/异步调整之后统一过门。
   */
  private async resolveStopGates(
    result: { stop: boolean; stopReason?: string },
  ): Promise<{ stop: boolean; stopReason?: string }> {
    if (!result.stop) return result;

    const goal = await this.applyGoalGate(result.stop, result.stopReason);
    // goal_achieved：权威放行，后两门不得把已验收的回合拽回去。
    // goal_budget_exceeded：预算触顶放行（goal 已解除），同样不再追加其它门。
    if (goal.stopReason === 'goal_achieved' || goal.stopReason === 'goal_budget_exceeded') {
      return goal;
    }
    // goal_pending：已拽回继续，后两门见 stop=false 自然不干预。
    if (!goal.stop) return goal;

    const verification = await this.applyVerificationGate(goal.stop, goal.stopReason);
    if (!verification.stop) return verification;

    return this.applyEvidenceGate(verification.stop, verification.stopReason);
  }

  /**
   * 循环级验证门（P0-3）：plan_execute 预测落空后，模型不应在未修复时直接结束。
   * 由 repair.verification.mode 控制：
   *  - 'off'（默认）：不干预
   *  - 'soft'：注入失败消息到对话（下一轮模型可见），不强制
   *  - 'hard'：注入失败消息并强制继续（stop=false），直到不再产生 handoff
   */
  private async applyVerificationGate(
    stop: boolean,
    stopReason?: string,
  ): Promise<{ stop: boolean; stopReason?: string }> {
    const mode = this.configCenter?.get('repair.verification.mode') as 'off' | 'soft' | 'hard' | undefined;
    if (!mode || mode === 'off') return { stop, stopReason };
    // report 显式交付优先于自动校验：模型已明确"结论交给用户"，不应被验证门拽回继续
    if (stopReason === 'say_submitted' || stopReason === 'say_failed') return { stop, stopReason };
    // 只在真正要停时消费 pending。此前在 stop=false 的工具轮就消费，
    // 导致 hard 的「强制续轮」是空操作，到最终 stop 时 pending 已空（假刹车）。
    if (!stop) return { stop, stopReason };
    if (!this.planHandoff.pending) return { stop, stopReason };

    const reason = this.planHandoff.pending;
    const verificationMsg: Message = {
      role: 'user',
      content: {
        type: 'text',
        text: `[Verification] 上一步 plan_execute 的预测落空（已交回主流程）：${reason}\n验证模式 ${mode}：请先修复该步的断言失败，不要直接宣布完成。`,
      },
    };
    await this.conversationStore.append(this.sessionDir, verificationMsg);
    this.outputHandler?.onStatus?.('Verification gate: plan_execute prediction failed, injected failure message', 'warn');
    this.planHandoff.pending = null; // 消费一次；hard 模式下新的 handoff 会再次置位

    if (mode === 'hard') {
      return { stop: false, stopReason: 'verification_pending' };
    }
    return { stop, stopReason }; // soft：仅注入消息，不强制
  }

  /**
   * 验证证据门（P1-B）：本轮修改了文件但没有任何验证证据（测试/编译/lint/typecheck）时，
   * 不允许直接结束。repair.evidenceGate：off=不干预；soft=注入消息；
   * hard=注入并强制继续。验证证据 = bash 跑过验证类命令（tools/evidence.ts）。
   */
  private async applyEvidenceGate(
    stop: boolean,
    stopReason?: string,
  ): Promise<{ stop: boolean; stopReason?: string }> {
    const mode = this.configCenter?.get('repair.evidenceGate.mode') as 'off' | 'soft' | 'hard' | undefined;
    if (!mode || mode === 'off') return { stop, stopReason };
    // 同验证门：report 显式交付优先（否则"改了文件没验证"会把已汇报的回合拽回继续）
    if (stopReason === 'say_submitted' || stopReason === 'say_failed') return { stop, stopReason };
    if (!this.turnHadMutation || this.turnEvidenceCount > 0) return { stop, stopReason };
    if (!stop) return { stop, stopReason };

    const evidenceMsg: Message = {
      role: 'user',
      content: {
        type: 'text',
        text: '[Evidence] 本轮修改了文件但没有产生任何验证证据（测试/编译/lint/typecheck）。请先运行验证（如 npm test / tsc --noEmit / cargo test），确认改动正确后再结束。',
      },
    };
    await this.conversationStore.append(this.sessionDir, evidenceMsg);
    this.outputHandler?.onStatus?.('Evidence gate: mutation without verification, injected evidence message', 'warn');

    if (mode === 'hard') {
      return { stop: false, stopReason: 'evidence_pending' };
    }
    return { stop, stopReason }; // soft：仅注入消息，不强制
  }

  /**
   * 执行侧工具准入（goal 黑名单 + Router 名单 + 激活工具包）。
   *
   * 单一真源：stage 的装配侧过滤与 ToolExecContext 的执行侧过滤都走这里；
   * `plan_execute` 的内层工具执行也复用同一谓词（它绕过 ToolExecContext，
   * 曾经可以无视 goal 黑名单直接跑 say/switch_mode/new_session/update_config）。
   */
  isToolAllowedForExecution(name: string): boolean {
    // 出口策略的工具管制（P1：原 goal 黑名单，现按当前策略链裁决）。
    // 与装配侧 filterToolsForGoal 走同一套谓词 —— 两处不同序会重演
    // 「看得见、调不通」（2026-10-10 陪伴工具踩过）。
    const policies = this.activeExitPolicies();
    if (policies.length > 0) {
      const verdict = resolveToolVerdict(policies, name);
      if (verdict === 'forbid') return false;
      if (verdict === 'force') return true;
    }
    if (!this.bundleRegistry) return true;
    const router = this.activeRouter;
    if (router.toolBlacklist.includes(name)) return false;
    if (router.toolAllowlist.length > 0) return router.toolAllowlist.includes(name);
    if (this.bundleRegistry.isAllMode()) return true;
    const active = this.bundleRegistry.getActiveToolNames();
    if (active.length === 0) return true;
    return active.includes(name);
  }

  /** 构造工具执行上下文（B1：每轮取当前值；可变状态经访问器读写） */
  private makeToolExecContext(): ToolExecContext {
    return {
      outputHandler: this.outputHandler,
      sessionDir: this.sessionDir,
      turn: this.currentTurn,
      loopHooks: this.loopHooks,
      turnRecorder: this.turnRecorder,
      dependencyAnalyzer: this.dependencyAnalyzer,
      // 引用分析能力（Phase 6）：插件经 ctx.register 注册、卸载自动摘除；
      // 这里**每回合现取**（ctx 字面量在每次工具批次时构造）⇒ 挂载/卸载即时生效，
      // 取不到（xref 未挂载）时消费侧自动退核心兜底。
      referenceAnalysis: this.pluginHost.get('referenceAnalysis') as
        | import('../tools/reference-analysis.js').ReferenceAnalysisCapability
        | undefined,
      gitManager: this.gitManager,
      conversationStore: this.conversationStore,
      configCenter: this.configCenter,
      toolExecutor: this.toolExecutor,
      toolRegistry: this.toolRegistry,
      resultBuffer: this.resultBuffer,
      abortController: this.abortController,
      dangerousTools: this.dangerousTools,
      allowlistTools: this.allowlistTools,
      allowedCommands: this.allowedCommands,
      // 权限统一（2026-10-13）：与工作区围栏同源的三件套 ——
      // approvedWriteRoots 共享引用（权限层写 / 围栏读），fence 参数供权限层做越界预判。
      approvedWriteRoots: this.approvedWriteRoots,
      workspaceFenceRoot: this.workspaceFenceRoot,
      workspaceFenceExtraRoots: this.workspaceFenceExtraRoots,
      loopGuard: this.loopGuard,
      getUnrestricted: () => {
        // AOR 由**会话级持久化**恢复 ⇒ 必须主动提示一次：重启后不再弹权限条，
        // 不说一句用户就会忘掉自己仍处于全放行 —— 这正是「越权」最容易发生的地方。
        // 2026-10-24：判据改为档位（full ⇔ unrestricted），提示语义不变。
        if (this.permissionProfile === 'full' && !this.aorRestoreNotified) {
          this.aorRestoreNotified = true;
          this.outputHandler?.onStatus?.(
            '⚠️ 本会话仍处于「完全访问」—— 由会话级持久化恢复。要收紧：打开输入框下的模式菜单改回「变更前确认」。',
            'warn',
          );
        }
        return this.permissionProfile === 'full';
      },
      setUnrestricted: (v) => {
        // 权限条上的 'aor' 应答 = 切到 full 档（不再是独立状态，走唯一写入口）
        this.setPermissionProfile(v ? 'full' : 'confirm');
      },
      getPermissionProfile: () => this.permissionProfile,
      getPendingImpact: () => this.pendingImpactInfo,
      setPendingImpact: (v) => { this.pendingImpactInfo = v; },
      markMutation: () => { this.turnHadMutation = true; },
      hadMutation: () => this.turnHadMutation,
      addEvidence: () => { this.turnEvidenceCount += 1; },
      evidenceCount: () => this.turnEvidenceCount,
      inlineToolResults: this.inlineToolResults,
      // 执行侧工具过滤（治本）：与**组装侧** stages/context.ts 同序 ——
      //   ① Router 白名单非空 → 只认白名单（陪伴等模式靠它放行）
      //   ② 否则按 bundle 展开；全量模式 / 空集 → 放行
      //   ③ 黑名单始终剔除
      // 曾经只看 bundle，与组装侧不同序 ⇒ 模式白名单下的工具「看得见、调不通」
      // （2026-10-10 把陪伴工具移出 common 时暴露）。undefined（未注入
      // bundleRegistry，如子 Agent）→ 不拦截，保持既有行为。
      isToolAllowedByBundle: (this.bundleRegistry || this.goalState?.active)
        ? (name: string) => this.isToolAllowedForExecution(name)
        : undefined,
    };
  }

  /**
   * 回收已处理图片：将非最后一轮的 image base64 替换为占位符。
   *
   * - 保留最后一条 user 消息中的图片（模型当前轮还在看）
   * - 更早的图片 → 用模型后续的回复作为描述，替换为纯文本占位符
   * - 无模型描述时 → 用元信息占位符
   * - 替换后的占位符包含 img_id，模型可通过 view_image 重新查看
   */
  /** 回收已处理图片：替换为可回溯文本占位符（B5 拆出至 loop-image.ts） */
  async recycleProcessedImages(): Promise<void> {
    return recycleImagesFromHistory({
      getConversationStore: () => this.conversationStore,
      getSessionDir: () => this.sessionDir,
      getImageStore: () => this.imageStore,
    });
  }

  /** 释放资源：停路由器（含 WorldEngine）+ 停调度器 */
  async shutdown(): Promise<void> {
    await this.activeRouter.onDeactivate?.(this).catch(() => {});
    // 兜底：无论 onDeactivate 是否异常/未覆盖到，强制停所有旁路 Agent（含 WorldEngine 的
    // WorldTicker.setInterval）——否则 ticker 会比 loop 活得更久、持续写 world.json（2026-10-28 硬化）
    try { await this.bypassManager?.deactivateAll(); } catch { /* ignore */ }
    await this.scheduler?.stop();
  }

  // ── 意图簇 + deep 压缩模板恢复（B3 拆出至 loop-cluster.ts；
  //    状态与消费入口已收敛为 clusterService，此处仅保留 deps 快照构造） ──

  /** 构造簇压缩族依赖快照（每轮现取当前值，mutable 字段实时读取） */
  private makeClusterDeps() {
    return {
      sessionDir: this.sessionDir,
      compressor: this.compressor,
      conversationStore: this.conversationStore,
      eventStore: this.eventStore,
      summaryStore: this.summaryStore,
      configCenter: this.configCenter,
      maxContextTokens: this.maxContextTokens,
      getCurrentIntentCapability: () => this.getCurrentIntentCapability(),
      logger: this.logger,
    };
  }

  /** 簇级压缩：检查指定簇是否超限，超限则压缩并存簇摘要（B3 拆出） */
  private async maybeCompressCluster(
    clusterId: string,
    lineStart: number,
    lineEnd: number,
    capability: string,
  ): Promise<void> {
    return maybeCompressCluster(this.makeClusterDeps(), clusterId, lineStart, lineEnd, capability);
  }

  /** 从 events.jsonl 回放 cluster_assign 事件，重建簇索引（B3 拆出） */
  private async loadClusterIndex(): Promise<Array<{
    cluster_id: string; capability: string; summary: string;
    line_start: number; line_end: number;
  }>> {
    return loadClusterIndex(this.makeClusterDeps());
  }

  // ── trigger_compression 工具入口（闭包触手正规化：工具层不再 as any 写私有字段） ──

  /** 写入 deep 压缩临时模板状态（level=deep 时工具调用） */
  setDeepCompressState(state: DeepCompressState): void {
    this.clusterService.setDeepCompressState(state);
  }

  /** 置位/复位强制重压缩标记（压缩完成后自动复位） */
  setNeedsCompression(v: boolean): void {
    this.clusterService.setNeedsCompression(v);
  }
}
