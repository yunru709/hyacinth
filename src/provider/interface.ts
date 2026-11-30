import type { Message, StreamEvent, ProviderType, ToolDefinition } from '../types.js';
import type { ToolPolicy } from './tool-policy.js';
import type { ModelMetaOverride } from './model-info.js';

/** Provider 能力描述 */
export interface ProviderCapabilities {
  toolCalling: boolean;
  streaming: boolean;
  adapterSupport: boolean;
  maxContextTokens: number;
  isLocal: boolean;
  /** 是否支持视觉/多模态（图片输入） */
  vision: boolean;
  /**
   * 模型输入类型白名单（唯一权威）：'text'|'image'|'document'|'audio'|'video'。
   * 缺省回退 = vision ? ['text','image'] : ['text']。
   * video/audio 输入门控统一查本字段。
   */
  inputTypes?: string[];
}

/**
 * Provider 接口 — 所有模型调用层的统一抽象。
 *
 * 实现类必须支持流式调用（AsyncIterable<StreamEvent>），
 * 并通过 getProviderType / getModel 暴露自身元信息。
 */
export interface Provider {
  /**
   * 创建流式对话，逐事件返回 StreamEvent。
   *
   * @param messages - 对话消息列表
   * @param tools    - 可选的工具定义列表
   */
  createStream(messages: Message[], tools?: ToolDefinition[], signal?: AbortSignal): AsyncIterable<StreamEvent>;

  /** 返回当前 Provider 的模型能力描述 */
  getCapabilities?(): ProviderCapabilities;

  /**
   * 运行时发现的模型元数据（L1；来自 model.discover 的 /models）。
   * 可选：旧实现不提供时消费点回落 resolveModelInfo / 目录 / 默认值。
   */
  getModelMeta?(): ModelMetaOverride | undefined;

  /** 返回当前 Provider 的类型标识 */
  getProviderType(): ProviderType;

  /** 返回当前 Provider 使用的模型名称 */
  getModel(): string;

  /**
   * 运行时切换 KVCache 隔离 ID（DeepSeek user_id / OpenAI user 字段）。
   * 可选能力：仅支持的 API 实现（deepseek/openai 及 compatible 族）；
   * anthropic/gemini/local 等无此参数的 API 不实现，调用方以 ?. 调用。
   * 长驻共享实例切换时注意并发互斥；按调用隔离请用
   * ModelChannelRegistry.createScopedProvider 现建实例。
   */
  setUserId?(userId: string): void;

  /**
   * 动态加载 LoRA Adapter（仅本地 Provider 支持）。
   * @param name - Adapter 名称
   * @param path - Adapter 权重文件路径
   */
  loadAdapter?(name: string, path: string): Promise<void>;

  /**
   * 卸载指定的 Adapter。
   * @param name - Adapter 名称
   */
  unloadAdapter?(name: string): Promise<void>;

  /**
   * 列出当前已加载的 Adapter。
   */
  listAdapters?(): Promise<string[]>;

  /**
   * 运行时动态开关 thinking/reasoning 模式。
   * 仅对支持 thinking 的 Provider（DeepSeek V4、Anthropic Extended Thinking 等）有效。
   * @param enabled 是否启用
   * @param effort  思考强度（DeepSeek: 'high' | 'max'；Anthropic: budget tokens）
   */
  setThinking?(enabled: boolean, effort?: string | number): void;

  /**
   * 运行时改「单次最大输出 token 数」（wire 上的 max_tokens）。
   * 不设配置项时沿用模型目录的上限 —— 即"默认拉满"。设小了就是主动收紧。
   * 与 setThinking 同为「每轮下发」的可选 setter：消费方 stages/llm.ts 每轮读配置后调用，
   * 因此包装类（ResilientProvider / 通道 provider）必须**转发**，否则静默失效。
   * @param maxOutputTokens 新的单次输出上限（> 0）
   */
  setMaxOutputTokens?(maxOutputTokens: number): void;

  /**
   * 运行时设置工具调用策略（2026-11-26）。
   *
   * 与 `setThinking` / `setMaxOutputTokens` 同为「每轮下发」的可选 setter：
   * 消费方（goal / verification / 自主模式）在需要时调用，未调用 ⇒ 不发送任何字段。
   * 包装类（ResilientProvider / fallback / 通道 provider）必须**转发**，否则静默失效。
   *
   * 映射由 `tool-policy.ts` 的纯函数负责，adapter 不要自己写 if/else。
   */
  setToolPolicy?(policy: ToolPolicy): void;

  // ⚠️ 2026-11-08：此处原有**第二份** `setUserId?(userId: string): void;` 声明，
  // 与上方 getModel() 之后那份完全重复（TypeScript 对同名可选方法只取其一，
  // 所以能编译，但会让读者以为两者语义不同）。
  // 已删除 —— `setUserId` 的唯一权威声明在文件上半部分。
}
