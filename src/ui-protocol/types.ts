// ============================================================
// UI 契约层 — 核心类型
// ============================================================
// 统一 UI 契约：为任意形态的 UI（TUI / WebUI / 未来渠道）提供
// 覆盖全部操作面的双向协议。本文件只定义协议类型与常量，
// 不依赖任何后端内部模块，保证协议层独立、可移植。
//
// 消息格式：
//   request  { id, method, params }      UI → 后端
//   response { id, ok, result|error }    后端 → UI
//   event    { type, payload }           后端 → UI（推送）
//
// method 命名空间：<domain>.<action>，domain 见 UI_DOMAIN。
// event 命名空间同为 <domain>.<action>，另有 'ui.' 保留前缀承载
// 连接生命周期事件（无对应域，属传输层）。
// ============================================================

// ────────────────────────────────────────────────────────────
// 传输无关的统一消息
// ────────────────────────────────────────────────────────────

/** 请求唯一 ID 类型（由 UI 客户端生成，用于关联响应） */
export type RequestId = string;

/** 错误信息 */
export interface UiError {
  code: string;
  message: string;
  /** 可选：错误详情（如 stack、path 等） */
  details?: unknown;
}

/** UI → 后端：RPC 请求 */
export interface UiRequest {
  kind: 'request';
  id: RequestId;
  /** 如 'config.get'、'session.list'、'model.switch' */
  method: string;
  params?: unknown;
}

/** 后端 → UI：RPC 响应 */
export interface UiResponse {
  kind: 'response';
  id: RequestId;
  ok: boolean;
  /** ok=true 时返回结果 */
  result?: unknown;
  /** ok=false 时返回错误 */
  error?: UiError;
}

/** 后端 → UI：事件推送 */
export interface UiEvent {
  kind: 'event';
  type: string;
  payload?: unknown;
}

/** 统一消息（三种形态的并集） */
export type UiMessage = UiRequest | UiResponse | UiEvent;

// ────────────────────────────────────────────────────────────
// 协议版本与能力协商（protocol.meta）
// ────────────────────────────────────────────────────────────

/**
 * UI 契约版本号（语义化）。客户端应读取 protocol.meta.version 并做
 * 兼容性判断；主版本变更 = 破坏性协议变更。
 */
export const UI_PROTOCOL_VERSION = '1.0.0';

/** protocol.meta.get 返回的完整能力描述（P5-3） */
export interface ProtocolMeta {
  /** 协议版本号（语义化） */
  version: string;
  /** 已注册域列表（如 ['message', 'state', ...]） */
  domains: string[];
  /** 每域可用方法（如 { message: ['chat', 'stop'], state: ['get'] }） */
  methods: Record<string, string[]>;
  /**
   * 方法参数 schema（可扩展：后续各域可声明参数形状）。
   * 当前协议层尚未声明逐方法 schema，此字段保留为扩展点。
   */
  schemas?: Record<string, unknown>;
}

// ────────────────────────────────────────────────────────────
// 领域命名空间常量（method 前缀）
// ────────────────────────────────────────────────────────────

export const UI_DOMAIN = {
  /** 消息流：chat / stop / askUserResolve / history */
  MESSAGE: 'message',
  /** 状态快照：model / provider / 模式 / token / 缓存 / plan */
  STATE: 'state',
  /** 会话管理：list / resume / create / delete / export / batchDelete / getLatest */
  SESSION: 'session',
  /** 配置读写：get / getAll / set / merge / reset / schema */
  CONFIG: 'config',
  /** 模型通道管理：providers / channels / switch / thinking / local* */
  MODEL: 'model',
  /** 命令系统：list / execute */
  COMMAND: 'command',
  /** 权限应答：resolve */
  PERMISSION: 'permission',
  /** 会话级执行模式：权限档位 get/setProfile + goal enterGoal/exitGoal */
  MODE: 'mode',
  /** 知识库：开关 / zone4（对应 TUI /zone4） */
  KB: 'kb',
  /** 后台进程（对应 TUI /bg）：list / kill */
  PROCESS: 'process',
  /** 旁路 agent 编排（对应 TUI /orchestrator）：get / setEnabled */
  ORCHESTRATOR: 'orchestrator',
  /** 上下文分区预览：previewZone */
  CONTEXT: 'context',
  /** 工具注册表：list / toggle / bundles */
  TOOL: 'tool',
  /** 技能注册表：list / get / toggle */
  SKILL: 'skill',
  /** 工具包：create / delete / activate / deactivate / addTools / removeTools / list */
  BUNDLE: 'bundle',
  /** MCP 服务器：list / add / remove / enable / disable / reconnect */
  MCP: 'mcp',
  /** 插件状态（B-4：挂载失败可见性）：内核挂载 list + 目录插件清单/启停/重载 */
  PLUGIN: 'plugin',
  /** Supervisor 监督状态（S5 可观测面）：status */
  SUPERVISOR: 'supervisor',
  /** 架构监督（扩展注册表方案）：目录/名单/生效视图 list / get / toggle */
  ARCH: 'arch',
  /** 陪伴模式：角色激活 / 音色库 / 生成语音 / 台词历史 */
  COMPANION: 'companion',
  /** 调度任务（对应 TUI /schedule）：list / add / addDaily / remove / toggle / runtime */
  SCHEDULE: 'schedule',
  /** 自动化链路（时间/条件/事件 → 动作链）：list / validate / create / remove / toggle */
  AUTOMATION: 'automation',
  /** 文件预览（WebUI「预览」栏数据面）：meta / list / read / browse / setRoot / rawUrl */
  PREVIEW: 'preview',
  /** 语音转文字（本地 SenseVoice）：状态/模型下载/转写（16kHz WAV base64） */
  STT: 'stt',
  /** 语音合成（本地 Fun-CosyVoice3）：环境/模型（base|rl）/服务启停/合成 */
  TTS: 'tts',
  /** 自主模式（出口即入口，2026-11-02）：status / setEnabled / stop / setBudget / removeTrigger */
  AUTO: 'auto',
  /** 协议元信息（P5-3）：版本/能力协商 get */
  META: 'meta',
} as const;

/**
 * 方法命名空间（<domain>.<action>）。
 *
 * P5-4 同源契约：本表必须与各域工厂实际返回的 handler 键**双向一致**——
 * 表里每一条都必须真实可调用，域实现的每一个方法都必须在表内声明。
 * 由 `index.test.ts` 的「常量同源守卫」用真实装配（UiProtocolSession 全域）
 * 双向断言，任一侧新增/遗漏都会让测试变红。
 *
 * 注意：中断入口是 `message.stop`（不是 message.interrupt）；
 * `message.interrupt` 是**事件**（见 UI_EVENT），不是方法。
 */
export const UI_METHOD = {
  // auto（自主模式，2026-11-02）：开关、急停、预算、删除单条触发项
  AUTO_STATUS: 'auto.status',
  AUTO_SET_ENABLED: 'auto.setEnabled',
  AUTO_STOP: 'auto.stop',
  AUTO_SET_BUDGET: 'auto.setBudget',
  AUTO_REMOVE_TRIGGER: 'auto.removeTrigger',
  // message
  MESSAGE_CHAT: 'message.chat',
  MESSAGE_STOP: 'message.stop',
  MESSAGE_HISTORY: 'message.history',
  MESSAGE_ASK_USER_RESOLVE: 'message.askUserResolve',
  // state
  STATE_GET: 'state.get',
  STATE_STATS: 'state.stats',
  STATE_SUBSCRIBE: 'state.subscribe',
  STATE_UNSUBSCRIBE: 'state.unsubscribe',
  // session
  SESSION_LIST: 'session.list',
  SESSION_RESUME: 'session.resume',
  SESSION_CREATE: 'session.create',
  SESSION_DELETE: 'session.delete',
  SESSION_SWITCH: 'session.switch',
  SESSION_EXPORT: 'session.export',
  SESSION_BATCH_DELETE: 'session.batchDelete',
  SESSION_GET_LATEST: 'session.getLatest',
  // config
  CONFIG_GET: 'config.get',
  CONFIG_GET_ALL: 'config.getAll',
  CONFIG_SET: 'config.set',
  CONFIG_MERGE: 'config.merge',
  CONFIG_RESET: 'config.reset',
  CONFIG_SCHEMA: 'config.schema',
  // model
  MODEL_LIST_PROVIDERS: 'model.listProviders',
  MODEL_LIST_MODELS: 'model.listModels',
  MODEL_SWITCH: 'model.switch',
  MODEL_TOGGLE: 'model.toggle',
  MODEL_SET_THINKING: 'model.setThinking',
  MODEL_LIST_CHANNELS: 'model.listChannels',
  MODEL_UPSERT_CHANNEL: 'model.upsertChannel',
  MODEL_REMOVE_CHANNEL: 'model.removeChannel',
  MODEL_SET_CHANNEL_MODEL: 'model.setChannelModel',
  MODEL_RESET_CHANNEL_MODEL: 'model.resetChannelModel',
  MODEL_SET_CHANNEL_ROLE: 'model.setChannelRole',
  MODEL_LIST_ROLES: 'model.listRoles',
  MODEL_GET_CHANNEL_INFO: 'model.getChannelInfo',
  MODEL_SOURCES: 'model.sources',
  MODEL_GET_ACTIVE: 'model.getActive',
  MODEL_DISCOVER: 'model.discover',
  MODEL_LIST_LOCAL_MODELS: 'model.listLocalModels',
  MODEL_SET_LOCAL_CONFIG: 'model.setLocalConfig',
  MODEL_LOCAL_START: 'model.localStart',
  MODEL_LOCAL_STOP: 'model.localStop',
  MODEL_LOCAL_SWITCH: 'model.localSwitch',
  MODEL_LOCAL_REGISTER: 'model.localRegister',
  MODEL_LOCAL_UNREGISTER: 'model.localUnregister',
  MODEL_LOCAL_SCAN: 'model.localScan',
  // command
  COMMAND_LIST: 'command.list',
  COMMAND_EXECUTE: 'command.execute',
  // permission
  PERMISSION_RESOLVE: 'permission.resolve',
  // mode（会话级执行模式）
  MODE_GET: 'mode.get',
  MODE_SET_PROFILE: 'mode.setProfile',
  MODE_ENTER_GOAL: 'mode.enterGoal',
  MODE_EXIT_GOAL: 'mode.exitGoal',
  // schedule
  SCHEDULE_LIST: 'schedule.list',
  SCHEDULE_ADD: 'schedule.add',
  SCHEDULE_ADD_DAILY: 'schedule.addDaily',
  SCHEDULE_REMOVE: 'schedule.remove',
  SCHEDULE_TOGGLE: 'schedule.toggle',
  SCHEDULE_RUNTIME: 'schedule.runtime',
  // automation（自动化链路：触发 + 动作链）
  AUTOMATION_LIST: 'automation.list',
  AUTOMATION_VALIDATE: 'automation.validate',
  AUTOMATION_CREATE: 'automation.create',
  AUTOMATION_REMOVE: 'automation.remove',
  AUTOMATION_TOGGLE: 'automation.toggle',
  // kb
  KB_GET: 'kb.get',
  KB_SET_ENABLED: 'kb.setEnabled',
  KB_SET_ZONE4: 'kb.setZone4',
  // process
  PROCESS_LIST: 'process.list',
  PROCESS_KILL: 'process.kill',
  // orchestrator
  ORCHESTRATOR_GET: 'orchestrator.get',
  ORCHESTRATOR_SET_ENABLED: 'orchestrator.setEnabled',
  // context
  CONTEXT_PREVIEW_ZONE: 'context.previewZone',
  CONTEXT_MANIFEST: 'context.manifest',
  CONTEXT_SET_ZONE_ENABLED: 'context.setZoneEnabled',
  // tool
  TOOL_LIST: 'tool.list',
  TOOL_TOGGLE: 'tool.toggle',
  TOOL_BUNDLES: 'tool.bundles',
  // skill
  SKILL_LIST: 'skill.list',
  SKILL_GET: 'skill.get',
  SKILL_TOGGLE: 'skill.toggle',
  // bundle
  BUNDLE_LIST: 'bundle.list',
  BUNDLE_CREATE: 'bundle.create',
  BUNDLE_DELETE: 'bundle.delete',
  BUNDLE_ACTIVATE: 'bundle.activate',
  BUNDLE_DEACTIVATE: 'bundle.deactivate',
  BUNDLE_ADD_TOOLS: 'bundle.addTools',
  BUNDLE_REMOVE_TOOLS: 'bundle.removeTools',
  // mcp
  MCP_LIST: 'mcp.list',
  MCP_ADD: 'mcp.add',
  MCP_REMOVE: 'mcp.remove',
  MCP_ENABLE: 'mcp.enable',
  MCP_DISABLE: 'mcp.disable',
  MCP_RECONNECT: 'mcp.reconnect',
  // plugin（内核挂载 list + 目录插件管理面）
  PLUGIN_LIST: 'plugin.list',
  PLUGIN_LIST_DIRECTORY: 'plugin.listDirectory',
  PLUGIN_ACTIVATE: 'plugin.activate',
  PLUGIN_DEACTIVATE: 'plugin.deactivate',
  PLUGIN_RELOAD: 'plugin.reload',
  // supervisor
  SUPERVISOR_STATUS: 'supervisor.status',
  // arch（架构监督）
  ARCH_LIST: 'arch.list',
  ARCH_GET: 'arch.get',
  ARCH_TOGGLE: 'arch.toggle',
  // companion
  COMPANION_GET: 'companion.get',
  COMPANION_ACTIVATE: 'companion.activate',
  COMPANION_DEACTIVATE: 'companion.deactivate',
  COMPANION_VOICES: 'companion.voices',
  COMPANION_VOICE_BIND: 'companion.voiceBind',
  COMPANION_ENSURE_SESSION: 'companion.ensureSession',
  COMPANION_VOICE_REGISTER: 'companion.voiceRegister',
  COMPANION_VOICE_DELETE: 'companion.voiceDelete',
  COMPANION_VOICE_LIST: 'companion.voiceList',
  COMPANION_VOICE_STATS: 'companion.voiceStats',
  COMPANION_VOICE_PRUNE: 'companion.voicePrune',
  COMPANION_SAY_HISTORY: 'companion.sayHistory',
  COMPANION_SCENE: 'companion.scene',
  // preview（文件预览数据面；字节流不进协议，url 由 read/rawUrl 签发）
  PREVIEW_META: 'preview.meta',
  PREVIEW_LIST: 'preview.list',
  PREVIEW_READ: 'preview.read',
  PREVIEW_BROWSE: 'preview.browse',
  PREVIEW_SET_ROOT: 'preview.setRoot',
  PREVIEW_RAW_URL: 'preview.rawUrl',
  // stt（语音转文字；音频 16kHz WAV base64 直传，模型下载/删除走域 + 进度事件）
  STT_STATUS: 'stt.status',
  STT_DOWNLOAD: 'stt.download',
  STT_REMOVE: 'stt.remove',
  STT_TRANSCRIBE: 'stt.transcribe',
  // tts（语音合成；本地 python 推理服务，模型 base|rl 增量下载）
  TTS_STATUS: 'tts.status',
  TTS_DETECT_PYTHON: 'tts.detectPython',
  TTS_SET_PYTHON_PATH: 'tts.setPythonPath',
  TTS_DOWNLOAD: 'tts.download',
  TTS_START: 'tts.start',
  TTS_STOP: 'tts.stop',
  TTS_SYNTHESIZE: 'tts.synthesize',
  TTS_SET_SAY_BROADCAST: 'tts.setSayBroadcast',
  // tts 引擎选择（「say 接在哪个」，voice.tts.engine；2026-10-26）
  TTS_ENGINES: 'tts.engines',
  TTS_SET_ENGINE: 'tts.setEngine',
  // tts 在线引擎配置表单（voice.tts.online.*；apiKey 明文不回传，只回 hasApiKey）
  TTS_ONLINE_CONFIG: 'tts.onlineConfig',
  TTS_SET_ONLINE_CONFIG: 'tts.setOnlineConfig',
  // tts 本地 breeze-tts-2 配置面（voice.tts.breeze.*；2026-10-26 第一档）
  // 此前 cliPath / modelPath / serverPort 只能手改 config.json，UI 零入口。
  // breezeConfig 回显时附带 cliExists / modelExists / serverRunning —— 「填了」≠「能用」。
  TTS_BREEZE_CONFIG: 'tts.breezeConfig',
  TTS_SET_BREEZE_CONFIG: 'tts.setBreezeConfig',
  TTS_BREEZE_START: 'tts.breezeStart',
  TTS_BREEZE_STOP: 'tts.breezeStop',
  // meta（P5-3 版本/能力协商）
  META_GET: 'meta.get',
} as const;

// ────────────────────────────────────────────────────────────
// 事件契约（P5-6：已下沉到中立层 src/events.ts）
// ────────────────────────────────────────────────────────────
// 事件是业务与 UI 的共享契约：产生者既有协议层（message.text /
// config.change…）也有业务核心（companion.say 由 AgentLoop 产生，
// companion.voice 由 TTS 流程产生）。放在协议层会让 AgentLoop 反向
// 依赖 UI 适配层，故下沉到跨层中立的 src/events.ts。
//
// 此处 re-export 仅为保持协议层对外契约完整 —— 客户端只 import
// 协议层即可拿到全部协议符号，无需知晓事件定义在别处。
// 协议层内部各域直接从 ../../events.js 引用源头。
export { UI_EVENT } from '../events.js';
export type { CompanionSayEvent, CompanionVoiceEvent } from '../events.js';

// ────────────────────────────────────────────────────────────
// 领域数据类型（与后端结构对齐，但独立定义）
// ────────────────────────────────────────────────────────────

/** 缓存命中统计（对应 backend CacheTurnRecord） */
export interface CacheStats {
  turn: number;
  timestamp: string;
  inputTokens: number;
  outputTokens: number;
  hitTokens: number;
  missTokens: number;
  hitRate: number;
}

/** 状态快照 —— 对应后端 TurnInfo + provider 路由信息 */
export interface StateSnapshot {
  sessionId: string;
  /** 当前会话目录（sessionId → sessionDir 由后端 sessionStore 解析；TUI 不直读 SessionManager） */
  sessionDir?: string;
  /** 当前模型名（如 claude-3-5-sonnet） */
  model: string;
  /** 当前提供商类型（如 anthropic / deepseek） */
  provider: string;
  /** 主对话所用的通道名（2026-10-01 通道统一：主对话也是一个调用点，role=chat） */
  channel?: string;
  /** 提供商标签（展示用，如 Anthropic） */
  providerLabel?: string;
  /** 是否本地模型（ollama/llamacpp） */
  isLocal?: boolean;
  /** 路由模式：auto | manual */
  routeMode?: 'automatic' | 'manual'; // 2026-11-05 由 'auto' 改名；后端兼容旧值
  /** 上下文模式：normal | companion */
  mode?: string;
  turnCount: number;
  maxTurns: number;
  tokensUsed: number;
  maxContextTokens: number;
  /** 上下文占用百分比（0-100） */
  contextUsagePct: number;
  compressCount: number;
  planStepsTotal?: number;
  planStepsDone?: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
  /** 当前轮次缓存命中率（0-100） */
  cacheHitRate?: number;
  /** 会话级缓存命中率**加权平均**（0-100）—— UI 主显示口径（最近一轮噪声大） */
  cacheHitRateAvg?: number;
  /** 命中率**显示片段**（后端已格式化，如 `95.2% turn (12t)` / `n/a`）；UI 只插值渲染 */
  cacheDisplay?: string;
  cacheHistory?: CacheStats[];
  /** 会话累计输入 token 总量（无 usage 字段的 provider 为 undefined） */
  totalInputTokens?: number;
  /** 会话累计输出 token 总量（无 usage 字段的 provider 为 undefined） */
  totalOutputTokens?: number;
  /** 最近一次状态更新时间（ISO） */
  updatedAt: string;
}

/** 会话元信息（对应后端 Session，省略内部 projectKey） */
export interface SessionMeta {
  id: string;
  createdAt: string;
  updatedAt: string;
  /** 开放类型：内置 normal/companion，插件渠道可扩展（如 hub） */
  type?: string;
  channel?: string;
}

/** 历史消息（message.history 返回元素，对应后端 ConversationEvent） */
export interface HistoryMessage {
  /** 事件类型：user_input | text | thinking | tool_call | tool_result | error | stop | usage */
  type: string;
  /** 文本内容（text / thinking / user_input / tool_result 等） */
  content?: string;
  /** 工具名（tool_call） */
  name?: string;
  /** 事件/工具调用唯一 ID */
  id?: string;
  /** 工具调用输入（tool_call 的 input） */
  input?: Record<string, unknown>;
  /** 关联的 tool_use_id（tool_result 归属） */
  toolUseId?: string;
  /** 错误消息（error）/ 停止说明 */
  message?: string;
  /** 停止原因（stop） */
  reason?: string;
  /** token 用量（usage） */
  inputTokens?: number;
  outputTokens?: number;
  /** 事件时间戳（ISO） */
  timestamp: string;
}

/** 配置变更事件（对应 RuntimeConfigCenter 的 ConfigChangeEvent） */
export interface ConfigChangeEvent {
  path: string;
  oldValue: unknown;
  newValue: unknown;
  timestamp: string;
}

/** 配置项描述（config.schema 的返回元素） */
export interface ConfigEntry {
  /** dot-path，如 session.maxTurns */
  path: string;
  /** 值类型：string | number | boolean | string[] | object */
  type: string;
  /** 当前值 */
  value: unknown;
  /** 默认值（未覆盖时） */
  default?: unknown;
  /** 最小值（number 时） */
  min?: number;
  /** 最大值（number 时） */
  max?: number;
  /** 步进（number 时） */
  step?: number;
  /** 枚举值（有限集合时） */
  enum?: unknown[];
  /** 展示标签 */
  label?: string;
  /** 说明 */
  description?: string;
}

/** 模型通道（对应后端 ModelChannelRegistry 的 ChannelConfig + name） */
export interface ModelChannel {
  name: string;
  provider?: string;
  model?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  description?: string;
  /** 模型元数据（来自 model.discover；仅展示/参考，不参与 provider 构造） */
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

/** 本地模型条目（对应后端 ModelEntry，省略内部 path 细节） */
export interface LocalModelEntry {
  name: string;
  modelFile: string;
  backend: string;
  port?: number;
  host?: string;
  ctxSize?: number;
  nGpuLayers?: number;
  enabled: boolean;
}

/** 调度任务（schedule.list 返回元素，对应后端 ScheduledTask） */
export interface ScheduledTaskLike {
  /** 唯一标识 */
  id: string;
  /** 任务名称 */
  name: string;
  /** 调度类型：interval | cron | daily | fixed-time | random */
  scheduleType: string;
  /** 是否启用 */
  enabled: boolean;
  /** 任务所属模式（可选） */
  mode?: 'normal' | 'companion';
  /** 上次执行时间 */
  lastRunAt: string | null;
  /** 下次执行时间 */
  nextRunAt: string | null;
  /** 累计执行次数 */
  runCount: number;
  /** 出错次数 */
  errorCount: number;
  /** 标签（分组/过滤） */
  tags: string[];
  /** 目标渠道名（可选） */
  channel?: string;
}

/** 提供商就绪状态（协议层派生的语义化状态，前端直接映射展示，不做业务判断） */
export type ProviderStatus = 'active' | 'local' | 'configured' | 'unconfigured';

/** 提供商摘要 */
export interface ProviderSummary {
  /** provider 类型（anthropic / openai / ...） */
  type: string;
  /** 展示名 */
  label: string;
  /** 当前模型 */
  model: string;
  /** 是否活跃（当前启用） */
  active: boolean;
  /** 是否本地 */
  isLocal?: boolean;
  /** 能力标签 */
  capabilities?: string[];
  /** API 密钥是否已配置（envKey 对应环境变量非空；本地 provider 无 envKey 时为 true） */
  configured?: boolean;
  /** 就绪状态（协议层派生）：active=当前启用 / local=本地 / configured=已配密钥 / unconfigured=未配密钥 */
  status?: ProviderStatus;
}

/** 命令定义（对应后端 SlashCommandDef 的协议化精简） */
export interface CommandDef {
  name: string;
  description: string;
  icon?: string;
  category?: string;
  args?: string;
  argOptions?: string[];
  executeLocal?: boolean;
  deprecated?: boolean;
  /** 子命令 */
  children?: CommandDef[];
}

/** 权限请求（permission.request 事件的 payload） */
export interface PermissionRequestInfo {
  /** 请求 ID（resolve 时回填） */
  id: string;
  toolName: string;
  input: Record<string, unknown>;
}

/** 权限应答类型 */
export type PermissionResult = 'yes' | 'no' | 'always' | 'aor';

/** 知识库状态（kb.get 返回；对应后端 KnowledgeBase） */
export interface KnowledgeBaseState {
  /** 知识库总开关 */
  enabled: boolean;
  /** Zone 4（联网检索）开关 */
  zone4Enabled: boolean;
}

/** 后台进程信息（process.list 返回元素；对应后端 BackgroundProcessInfo） */
export interface ProcessInfoLike {
  handle: string;
  name: string;
  command: string;
  pid: number | null;
  status: 'running' | 'stopped' | 'crashed';
  startTime: string;
  outputSize: number;
}


/** 旁路 agent 编排状态（orchestrator.get 返回；对应 TUI /orchestrator） */
export interface OrchestratorState {
  /** orchestrator 旁路 agent 是否激活 */
  active: boolean;
  /** 当前激活的全部旁路 agent 名称 */
  activeAgents: string[];
}
