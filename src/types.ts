// === Message 相关 ===
export type MessageRole = 'system' | 'user' | 'assistant';

export interface TextContent {
  type: 'text';
  text: string;
  cache_control?: { type: 'ephemeral'; ttl?: '5m' | '1h' };
}

export interface ThinkingContent {
  type: 'thinking';
  thinking: string;
}

export interface ToolUseContent {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultContent {
  type: 'tool_result';
  tool_use_id: string;
  /**
   * 工具结果内容（2026-11-26 放宽）。
   *
   * - `string`：纯文本结果（绝大多数工具）；
   * - 块数组：可携带图片。Anthropic / Gemini 3+ 原生支持；OpenAI Chat Completions
   *   只接受文本，发送时由适配器降级为文本占位。
   *
   * ⚠️ 消费方**不要**直接对它做字符串操作（md5 / match / 模板拼接），
   * 先走 `utils/tool-result.ts` 的 `toolResultToText()` / `toolResultBlocks()`。
   */
  content: string | Array<TextContent | ImageContent>;
  is_error?: boolean;
}

export type ImageSource =
  | { type: 'base64'; media_type: string; data: string }
  | { type: 'url'; url: string };

/**
 * 泛化媒体源（多模态视频/音频输入）。
 * ImageSource 兼容：同构 + file 本地引用分支（大媒体：发送时由管线解析为内联/抽帧）。
 */
export type MediaSource =
  | { type: 'base64'; media_type: string; data: string }
  | { type: 'url'; url: string }
  | { type: 'file'; path: string };

export interface ImageContent {
  type: 'image';
  source: ImageSource;
  cache_control?: { type: 'ephemeral'; ttl?: '5m' | '1h' };
}

/** 视频内容块（模型支持 video 输入时发送；sampling 为请求提示，非硬约束） */
export interface VideoContent {
  type: 'video';
  source: MediaSource;
  media_type: string;
  sampling?: { fps?: number; max_frames?: number; max_long_side_pixel?: number };
  cache_control?: { type: 'ephemeral'; ttl?: '5m' | '1h' };
}

/** 音频内容块 */
export interface AudioContent {
  type: 'audio';
  source: MediaSource;
  media_type: string;
  cache_control?: { type: 'ephemeral'; ttl?: '5m' | '1h' };
}

export type MessageContent = TextContent | ThinkingContent | ToolUseContent | ToolResultContent | ImageContent | VideoContent | AudioContent;

export interface Message {
  role: MessageRole;
  content: MessageContent | MessageContent[];
  /**
   * 入站消息的时间锚点（本地 'YYYY-MM-DD HH:mm'）——回答"这句是什么时候说的"。
   *
   * 写入时机：**只在用户消息落盘时**按概率写入（NormalRouter.stampInboundMessage，
   * 与 Zone 5 的 `# currentDate` 共用「距上次注入的间隔 → 概率」那套基准）。
   * 工具续跑与内部轮次（loopMsg / verification / evidence）不写——那些时间属于
   * "此刻几点"，只该待在本轮 Zone 5 用完即弃（用户裁定 2026-09-30）。
   *
   * 组装时由 composer 转成一个前置文本块后**剥掉本字段**（见 withTimeAnchor）：
   * 它只服务存储与 UI 读取，绝不作为字段进 API 请求体。
   */
  timestamp?: string;
  /** 所属意图簇 ID（旁路 orchestrator 归类后回填，用于按意图过滤历史） */
  _cluster_id?: string;
  /** 被簇级压缩的标记（方案 3.6/决策C：压缩不丢弃，追加标记；仅保留最近一次压缩记录） */
  _compressed?: {
    /** 所属意图簇 capability（coding/chat/tool_use...） */
    intent: string;
    /** 压缩后摘要的 hash（用于去重/追溯） */
    summary_hash: string;
    /** 压缩时间 ISO 字符串 */
    compressed_at: string;
  };
}

// === Tool 相关 ===
export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResult {
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

// === Stream Event 相关 ===
export type StreamEventType = 'TEXT' | 'THINKING' | 'TOOL_USE' | 'IMAGE' | 'USAGE' | 'STOP';

export type StreamEvent =
  | { type: 'TEXT'; content: string }
  | { type: 'THINKING'; content: string }
  // incomplete：参数在流式传输中被截断（JSON 解析失败，或 OpenAI 系 finish_reason='length'）。
  // 标记由 provider 在 finish_reason 时刻一并算出（此刻它同时握着 complete 与 finish_reason）。
  // 消费方 stages/llm.ts 据此**跳过执行**，改为回注一条合成 tool_result 告知模型 —— 目的是
  // 阻断「半截 content 被当成完整内容 write 落盘」这类静默数据损坏。
  | { type: 'TOOL_USE'; id: string; name: string; input: Record<string, unknown>; incomplete?: boolean }
  | { type: 'IMAGE'; source: ImageSource }
  | { type: 'USAGE'; input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; cache_hit_tokens?: number; cache_miss_tokens?: number }
  | { type: 'STOP'; reason: string };

// === Session 相关 ===

/**
 * 会话类型 —— 开放可扩展：
 * 内置 normal / companion 两种，插件/渠道可声明新类型（如 hub、coding）。
 * 用 `(string & {})` 保留字符串字面量提示，同时允许任意扩展名。
 */
export type SessionType = 'normal' | 'companion' | (string & {});

/** 内置会话类型常量（供代码引用，避免魔法字符串） */
export const SESSION_TYPE_NORMAL = 'normal';
export const SESSION_TYPE_COMPANION = 'companion';

export interface Session {
  id: string;
  projectKey: string;
  createdAt: string;
  updatedAt: string;
  type?: SessionType;
  /** 创建此 session 的渠道：'webui' | 'tui' | 'feishu' 等 */
  channel?: string;
  /** 一次性临时会话（定时任务 sessionPolicy='new' 建的）——列表应隐藏，5min 后销毁 */
  ephemeral?: boolean;
}

export interface SessionStats {
  input_tokens: number;
  output_tokens: number;
  turn_count: number;
  compact_count: number;
  current_context_tokens: number;
  /** 每轮缓存命中记录（用于分析前缀缓存稳定性） */
  cache_turns?: Array<{
    turn: number;
    timestamp: string;
    inputTokens: number;
    outputTokens: number;
    hitTokens: number;
    missTokens: number;
    hitRate: number;
  }>;
}

// === Provider 相关 ===
// ProviderType 由 factory-registry 注册表键派生（P5-15，方案 C）——
// 手写 16 值联合已删除，新增厂商只改注册表一处，类型自动收敛。
// import + re-export 均为 type-only，不引入运行时依赖（本文件保持纯类型中立层）。
import type { ProviderType } from './provider/factory-registry.js';
export type { ProviderType } from './provider/factory-registry.js';

export interface ProviderConfig {
  // type 放宽为 string：B-3 后运行时 registerProviderFactory 可注册内置 ProviderType
  // 之外的厂商（内置厂商仍由 ProviderType 联合 + Record 注解编译期守卫）
  type: string;
  apiKey: string;
  baseUrl?: string;
  model: string;
  /** 单次请求最大输出 token 数。不传则从模型目录/Provider 配置中自动获取。 */
  maxOutputTokens?: number;
  /** DeepSeek KVCache 隔离 ID。不同角色应使用不同的 userId 避免缓存互相污染。 */
  userId?: string;
  /** 通用字段（userId/采样参数等；工厂层归一 userId 进 fields） */
  fields?: ProviderFields;
  /** 采样参数（temperature/topP/frequencyPenalty/presencePenalty；让配置生效） */
  sampling?: ProviderSampling;
  /**
   * 运行时发现的模型元数据（L1 优先级；来自 model.discover 的 /models）。
   * 内联结构（不 import model-info.ts，避免 types ↔ model-info 类型环）。
   */
  modelMeta?: {
    contextWindow?: number;
    maxOutputTokens?: number;
    input?: string[];
    reasoning?: boolean;
    thinkingLevels?: string[];
    tools?: boolean;
    structuredOutput?: boolean;
    cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  };
}

import type { ProviderFields, ProviderSampling } from './provider/fields.js';
export type { ProviderFields, ProviderSampling } from './provider/fields.js';

// === 依赖图谱 STUB ===
export interface FilePosition {
  file: string;
  line: number;
  column?: number;
}

export interface SymbolReference {
  symbol: string;
  kind: 'variable' | 'function' | 'class' | 'import' | 'type';
  definedAt: FilePosition;
  references: FilePosition[];
}

export interface ChangeImpact {
  modifiedSymbols: SymbolReference[];
  affectedFiles: string[];
  affectedReferences: FilePosition[];
  riskLevel: 'low' | 'medium' | 'high';
  recommendation: string;
}

// === MCP 相关 ===
export interface MCPConfig {
  /** MCP Server 唯一名称 */
  name: string;
  /** stdio 传输：启动子进程的命令 */
  command?: string;
  /** stdio 传输：命令参数 */
  args?: string[];
  /** HTTP SSE 传输：Server URL */
  url?: string;
  /** 环境变量 */
  env?: Record<string, string>;
  /** SSE 认证请求头 */
  headers?: Record<string, string>;
  /** 包类型："npm" | "python"，指定则需要框架统一安装 */
  packageType?: 'npm' | 'python';
  /** npm/python 包名 */
  package?: string;
  /** 目标版本，省略则用 latest */
  packageVersion?: string;
  /** 连接超时（毫秒），默认 30000 */
  connectTimeout?: number;
  /** 工具调用超时（毫秒），默认 60000 */
  callTimeout?: number;
}

// === Skill 相关 ===
export interface SkillDefinition {
  /** 唯一名称 */
  name: string;
  /** 简短描述（用于索引显示） */
  description: string;
  /** 提示词模板（支持 {{variable}} 占位符） */
  promptTemplate: string;
  /** 关联的工具名称列表 */
  relatedTools: string[];
  /**
   * 【目录式 skill】主体文件所在目录（绝对路径 ✓）
   * 只有「一个文件夹 ＋ SKILL.md」这种形态才有；单文件 .md 形态为 undefined ✓。
   * 用途：主体里写「细则见 references/x.md」这类**相对路径**时，以此目录为基准用 read 工具取 ✓
   * （注入文本里会带上这一行，否则相对路径无从解析 ✗）
   */
  dir?: string;
  /** 来源：内置 / 文件加载 / 插件注册 */
  source: 'builtin' | 'file' | 'plugin';
}

// === Sub-Agent 相关 ===

export interface AgentDefinition {
  /** 唯一标识符 */
  name: string;
  /** 运行时实例 ID（支持同一 name 的多实例分身，自动生成） */
  instanceId?: string;
  /** 角色描述，供主 Agent 判断何时使用该子 Agent */
  description: string;
  /** 系统提示词模板（支持 {{task}} 占位符，首次委派时解析为固定指引；任务经 user 消息传递） */
  systemPrompt: string;
  /** 工具白名单（空数组表示允许所有工具） */
  allowedTools: string[];
  /** 可选的模型偏好 */
  modelPreference?: string;
  /** 该子 Agent 的最大执行轮次 */
  maxTurns: number;
  /** 输出格式（默认 text） */
  outputFormat?: 'text' | 'json';
  /** JSON 模式的输出 schema */
  outputSchema?: Record<string, unknown>;
  /** 子 Agent 会话 TTL（分钟），超时未调用则自动清理重建。默认 10 */
  sessionTtlMinutes?: number;
}

export interface AgentResult {
  /** 子 Agent 名称 */
  agentName: string;
  /** 分配的任务 */
  task: string;
  /** 执行状态 */
  status: 'completed' | 'max_turns_reached' | 'error';
  /** 执行摘要 */
  summary: string;
  /** 实际执行轮次 */
  turns: number;
  /** 修改的文件列表 */
  filesModified: string[];
}

// === 思考强度档位（2026-10-26）===

/**
 * 推理/思考强度档位（OpenAI 兼容层的 `reasoning_effort` 直接透传这个值）。
 *
 * 为什么是这五档：上游实际使用的取值集合就是 `minimal|low|medium|high|max`
 * （OpenAI 系有 minimal/low/medium/high，DeepSeek V4 用 high/max）。
 * 原先只声明 'high'|'max' 会把"低档"整个表达不出来。
 *
 * ⚠️ 这是**能力上限**而不是每个模型都支持：具体某个模型接受哪些值由上游决定，
 * 传不认识的档位会被上游 400。
 *
 * 为什么放在根级 `types.ts` 而不是 `provider/model-types.ts`：
 * ① 它是 UI 也要用的**中立常量** —— TUI 的 `/channel config <名> thinking <档位>`
 *    要把档位列给用户看；
 * ② 规则 5 禁止 gateway 直连 provider，而根级文件属 UI_DIRECT_EXCLUDED（豁免）
 *    ⇒ 两边都能取到同一份，不必各写一份（曾因此漂移成 TUI 只有 high/max）。
 */
export const REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'max'] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
