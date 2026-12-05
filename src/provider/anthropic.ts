import Anthropic from '@anthropic-ai/sdk';
import type {
  Message,
  StreamEvent,
  ProviderType,
  ProviderConfig,
  ToolDefinition,
  MessageContent,
} from '../types.js';
import type { Provider, ProviderCapabilities } from './interface.js';
import { getModelInfo } from './catalog.js';
import { resolveModelInfo, type ModelMetaOverride } from './model-info.js';
import { translateFields } from './fields.js';
import type { ProviderFields, ProviderSampling } from './fields.js';
import { recoverToolArguments, logToolArgsWarning } from './tool-args-recovery.js';
import { sanitizeText, sanitizeStrings } from './sanitize.js';
import { toProviderError } from './errors.js';
import { buildAnthropicThinking, normalizeThinkingStyle, type ThinkingStyle } from './thinking-style.js';
import { toAnthropicToolChoice, type ToolPolicy } from './tool-policy.js';
/** AnthropicProvider 构造选项（在 ProviderConfig 基础上扩展） */
export interface AnthropicProviderOptions {
  /** 必须提供 apiKey，或通过 ANTHROPIC_API_KEY 环境变量自动读取 */
  apiKey?: string;
  /** 可选自定义 base URL（代理/企业端点） */
  baseUrl?: string;
  /** 模型名称，默认 claude-sonnet-5 */
  model?: string;
  /** 运行时发现的模型元数据（L1；来自 model.discover 的 /models） */
  modelMeta?: ModelMetaOverride;
  /** 单次请求最大输出 token 数。兼容旧键名 maxTokens。 */
  maxOutputTokens?: number;
  /** @deprecated 使用 maxOutputTokens */
  maxTokens?: number;
  /** 是否启用 extended thinking，默认 false */
  thinkingEnabled?: boolean;
  /** thinking 预算 token 数，默认 10000（仅在 thinkingEnabled=true 时生效） */
  thinkingBudget?: number;
  /**
   * 思考接线方式（见 `thinking-style.ts`）。缺省 `anthropic` = 原生延长思考语法。
   * 走 anthropic **兼容**端点、但未验证其 thinking 语法的厂商可声明 `none` ⇒ 静默不发。
   */
  thinkingStyle?: ThinkingStyle;
  /** 覆盖 ProviderType（MiniMax/Qwen/Zhipu/MiMo 等兼容协议用） */
  providerType?: ProviderType;
  /** 缓存隔离 ID（anthropic 协议 → metadata.user_id；仅显式设置才发） */
  userId?: string;
  /** 通用字段（userId → metadata.user_id；仅显式设置才发，保守） */
  fields?: ProviderFields;
  /** 采样参数（temperature/topP；翻译层注入请求 body） */
  sampling?: ProviderSampling;
  /** 通用字段 → wire 字段名覆盖（映射数据化：providers.json 可配置） */
  fieldMap?: Partial<Record<keyof ProviderFields, string>>;
}

/**
 * Anthropic Provider — 通过 @anthropic-ai/sdk 实现流式调用。
 *
 * 支持：
 * - Extended Thinking（thinking 模式）
 * - Prompt Caching（cache_control 标记）— message 层面的断点由 context/cache-strategy.ts 统一管理
 * - 流式返回 StreamEvent（TEXT / THINKING / TOOL_USE / USAGE / STOP）
 */
export class AnthropicProvider implements Provider {
  private client: Anthropic;
  private model: string;
  private maxTokens: number;
  private thinkingEnabled: boolean;
  private thinkingBudget: number;
  /** 工具调用策略（2026-11-26）：未设置 ⇒ 不发送任何字段（行为不变） */
  private toolPolicy?: ToolPolicy;
  /** 思考接线方式（缺省 anthropic = 原生延长思考语法） */
  private readonly thinkingStyle: ThinkingStyle;

  private _providerType: ProviderType;
  private userId?: string;
  private sampling?: ProviderSampling;
  private fieldMap?: Partial<Record<keyof ProviderFields, string>>;
  /** 运行时发现的模型元数据（L1；来自 model.discover 的 /models） */
  private modelMeta?: ModelMetaOverride;

  constructor(opts: AnthropicProviderOptions = {}) {
    this._providerType = opts.providerType ?? 'anthropic';
    const isAnthropic = this._providerType === 'anthropic';
    const apiKey = opts.apiKey ?? (isAnthropic ? process.env.ANTHROPIC_API_KEY : undefined);
    if (!apiKey) {
      const label = isAnthropic ? 'Anthropic' : this._providerType.toUpperCase();
      const envVar = isAnthropic ? 'ANTHROPIC_API_KEY' : `${this._providerType.toUpperCase()}_API_KEY`;
      throw new Error(
        `${label} API key is required. Set ${envVar} environment variable or pass apiKey in options.`,
      );
    }

    this.client = new Anthropic({
      apiKey,
      baseURL: opts.baseUrl ?? process.env.ANTHROPIC_BASE_URL,
      // 2026-11-30 审计修复：同 openai.ts —— 关掉 SDK 内建重试，避免三层放大。
      maxRetries: 0,
    });

    // 2026-10-02：移除第三层硬编码模型名（'claude-sonnet-5'）。
    // 该层实际不可达（opts.model 由 createProviderFromConfig 填好，已含出厂快照兜底），
    // 留着等于"代码里藏了一份配置"。缺值时应以哨兵显形，而不是静默换一个模型。
    this.model = opts.model?.trim() || 'unknown';
    this.modelMeta = opts.modelMeta;
    // 模型目录一律按**实例自身厂商类型**查询。
    // AnthropicProvider 同时承载 anthropic / qwen / minimax / mimo 等 Anthropic 协议厂商，
    // 此前这里写死 'anthropic' ⇒ 那些厂商的模型元数据永远查不到，表现为三重静默偏差：
    //   输出上限回落 8192（qwen 实际 131072、MiniMax-M3 是 512000，长回答被腰斩）、
    //   上下文窗口恒报 200000（qwen/MiMo 实际 1M ⇒ 压缩过早）、视觉能力恒为真。
    const modelInfo = resolveModelInfo(this._providerType, this.model, opts.modelMeta);
    this.maxTokens = opts.maxOutputTokens                         // ① 临时覆盖
      ?? opts.maxTokens                                           // 向后兼容
      ?? modelInfo?.maxOutputTokens                               // ② 模型目录（L1 > L2/L3）
      ?? 8192;                                                     // ③ 兜底
    this.thinkingEnabled = opts.thinkingEnabled ?? false;
    this.thinkingBudget = opts.thinkingBudget ?? 10000;
    // 缺省 anthropic：原生延长思考语法。兼容端点未验证语法时可声明 none（静默不发）。
    this.thinkingStyle = normalizeThinkingStyle(opts.thinkingStyle) ?? 'anthropic';
    this.userId = opts.fields?.userId ?? opts.userId;
    this.sampling = opts.sampling ?? modelInfo?.sampling; // 三级兜底：激活配置 → 模型目录默认
    this.fieldMap = opts.fieldMap;
  }

  getProviderType(): ProviderType {
    return this._providerType;
  }

  /** 运行时发现的模型元数据（L1；来自 model.discover 的 /models） */
  getModelMeta(): ModelMetaOverride | undefined {
    return this.modelMeta;
  }

  getModel(): string {
    return this.model;
  }

  getCapabilities(): ProviderCapabilities {
    const info = resolveModelInfo(this._providerType, this.model, this.modelMeta);
    return {
      toolCalling: true,
      streaming: true,
      adapterSupport: false,
      maxContextTokens: info?.contextWindow ?? 200000,
      isLocal: false,
      vision: info?.capabilities.vision ?? true, // Anthropic models mostly support vision
      inputTypes: info?.capabilities.inputTypes ?? (info?.capabilities.vision ? ['text', 'image'] : ['text']),
    };
  }

  /** 运行时切换 thinking 模式 */
  setThinking(enabled: boolean, budget: number = 10000): void {
    this.thinkingEnabled = enabled;
    this.thinkingBudget = budget;
  }

  /** 工具调用策略（2026-11-26）。未设置 ⇒ 不发送任何字段；映射见 tool-policy.ts。 */
  setToolPolicy(policy: ToolPolicy): void {
    this.toolPolicy = policy;
  }

  /** 运行时改单次输出上限（wire 的 max_tokens）。见 Provider 接口 setMaxOutputTokens 说明。 */
  setMaxOutputTokens(maxOutputTokens: number): void {
    if (!Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) return;
    this.maxTokens = maxOutputTokens;
  }

  async *createStream(
    messages: Message[],
    tools?: ToolDefinition[],
    signal?: AbortSignal,
  ): AsyncIterable<StreamEvent> {
    // ---- 构建请求参数 ----
    // 使用 MessageCreateParamsNonStreaming（stream 字段可选），stream() 方法内部会自动设置 stream: true
    const { system, messages: filteredMessages } = this.extractSystemAndMessages(messages);

    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model: this.model,
      max_tokens: this.maxTokens,
      messages: filteredMessages,
    };

    // system prompt（Anthropic API 要求通过 system 参数传递，不能出现在 messages 中）
    if (system) {
      params.system = system;
    }

    // tools
    if (tools && tools.length > 0) {
      params.tools = this.convertTools(tools);
    }

    // 工具调用策略（2026-11-26）：未设置 ⇒ 不发送任何字段（行为不变）
    if (this.toolPolicy?.toolChoice !== undefined) {
      params.tool_choice = toAnthropicToolChoice(
        this.toolPolicy.toolChoice,
        this.toolPolicy.parallelToolCalls,
      );
    }

    // thinking —— 接线方式由 style 决定（缺省 anthropic 原生语法；关或不支持则不发）
    const thinkingParams = buildAnthropicThinking(
      this.thinkingStyle,
      this.thinkingEnabled,
      this.thinkingBudget,
    );
    if (thinkingParams) {
      params.thinking = thinkingParams;
    }

    // 通用字段翻译：metadata.user_id（仅显式设置才发）+ 采样参数（temperature/topP）
    const { topLevel, metadata } = translateFields(
      'anthropic',
      { ...this.sampling, userId: this.userId },
      this.fieldMap,
    );
    if (metadata) {
      (params as unknown as Record<string, unknown>).metadata = metadata;
    }
    Object.assign(params as unknown as Record<string, unknown>, topLevel);

    // ---- 流式消费 ----
    const stream = this.client.messages.stream(params, { signal });

    // 追踪正在构建的 tool_use
    let currentToolUse: { id: string; name: string; inputJson: string } | null = null;
    // 是否收到过 stop_reason（Anthropic 在 message_delta 事件里给）。流若被提前切断就
    // 拿不到它 ⇒ stopReason 落空 ⇒ finalize 默认成 end_turn ⇒ 静默截断（见循环后的合成 STOP）。
    let sawStopReason = false;
    // 累计 usage
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadInputTokens: number | undefined;
    let cacheCreationInputTokens: number | undefined;

    try {
      for await (const event of stream) {
        switch (event.type) {
          // ---- message_start：获取初始 usage ----
          case 'message_start': {
            const usage = event.message.usage;
            if (usage) {
              inputTokens = usage.input_tokens;
              if (usage.cache_read_input_tokens != null) {
                cacheReadInputTokens = usage.cache_read_input_tokens;
              }
              if (usage.cache_creation_input_tokens != null) {
                cacheCreationInputTokens = usage.cache_creation_input_tokens;
              }
            }
            break;
          }

          // ---- content_block_start：检测 tool_use / thinking 块 ----
          case 'content_block_start': {
            const block = event.content_block;
            if (block.type === 'tool_use') {
              currentToolUse = {
                id: block.id,
                name: block.name,
                inputJson: '',
              };
            }
            // thinking 块的起始没有内容需要 emit，等待 delta
            break;
          }

          // ---- content_block_delta：增量文本 / thinking / tool input ----
          case 'content_block_delta': {
            const delta = event.delta;
            if (delta.type === 'text_delta') {
              yield { type: 'TEXT', content: delta.text };
            } else if (delta.type === 'thinking_delta') {
              yield { type: 'THINKING', content: delta.thinking };
            } else if (delta.type === 'input_json_delta') {
              if (currentToolUse) {
                currentToolUse.inputJson += delta.partial_json;
              }
            }
            break;
          }

          // ---- content_block_stop：完成 tool_use 块 ----
          case 'content_block_stop': {
            if (currentToolUse) {
              const raw = currentToolUse.inputJson || '';
              const { recovered, complete, error } = recoverToolArguments(raw, currentToolUse.name);
              if (!complete) {
                logToolArgsWarning('anthropic', currentToolUse.name, raw, error);
              }
              yield {
                type: 'TOOL_USE',
                id: currentToolUse.id,
                name: currentToolUse.name,
                input: recovered,
                // 已知不对称：Anthropic 的 stop_reason 要等 message_delta 才到，此处拿不到，
                // 故只以 JSON 解析失败为准 —— "JSON 合法但被截断"在本路径拦不住。
                incomplete: !complete,
              };
              currentToolUse = null;
            }
            break;
          }

          // ---- message_delta：stop_reason + output usage ----
          case 'message_delta': {
            if (event.usage) {
              outputTokens = event.usage.output_tokens;
            }
            if (event.delta.stop_reason) {
              // 先 emit USAGE，再 emit STOP
              const usageEvent: StreamEvent = {
                type: 'USAGE',
                input_tokens: inputTokens,
                output_tokens: outputTokens,
              };
              if (cacheReadInputTokens != null) {
                usageEvent.cache_read_input_tokens = cacheReadInputTokens;
              }
              if (cacheCreationInputTokens != null) {
                usageEvent.cache_creation_input_tokens = cacheCreationInputTokens;
              }
              yield usageEvent;
              sawStopReason = true;
              yield { type: 'STOP', reason: event.delta.stop_reason };
            }
            break;
          }

          // message_stop / 其他事件不需要特殊处理
          default:
            break;
        }
      }

      // ── 收尾：流自然结束但全程没收到 stop_reason ⇒ 连接被提前切断 ──────────
      // Anthropic 的 stop_reason 只在 message_delta 事件里给；拿不到它 ⇒ stopReason
      // 落空 ⇒ finalize 默认成 end_turn ⇒ 截断续写保护不触发 ⇒ 静默截断。
      // （tool_use 在 content_block_stop 即时 emit，无累积，故此处无需补发。）
      if (!sawStopReason) {
        yield { type: 'STOP', reason: 'incomplete' };
      }
    } catch (error: unknown) {
      // 2026-11-08：message 一字不变，只挂结构化 kind/status（见 errors.ts 文件头）。
      if (error instanceof Anthropic.APIError) {
        throw toProviderError(`Anthropic API error (${error.status}): ${error.message}`, error, {
          providerType: 'anthropic',
          status: error.status,
        });
      }
      if (error instanceof Error) {
        throw toProviderError(`Anthropic stream error: ${error.message}`, error, {
          providerType: 'anthropic',
        });
      }
      throw error;
    }
  }

  // ---- 内部转换方法 ----

  /**
   * 从消息列表中提取 system 消息和 user/assistant 消息。
   *
   * Anthropic API 要求 system prompt 通过 `system` 参数传递，
   * 不能出现在 messages 数组中。此方法将 role='system' 的消息提取出来，
   * 拼接为 system 字符串或 TextBlockParam 数组（含 cache_control 时），
   * 仅 role='user' 和 role='assistant' 的消息进入 messages 数组。
   */
  private extractSystemAndMessages(messages: Message[]): {
    system?: string | Anthropic.TextBlockParam[];
    messages: Anthropic.MessageParam[];
  } {
    // 发送边界统一清洗：递归清洗全部将进 API 请求体的字符串（含 tool_use 参数 /
    // thinking 等单点漏网字段），与各 block 内部 sanitizeText 幂等。
    messages = sanitizeStrings(messages);
    const systemBlocks: Anthropic.TextBlockParam[] = [];
    const filteredMessages: Anthropic.MessageParam[] = [];

    for (const msg of messages) {
      if (msg.role === 'system') {
        // 提取 system 消息的内容块
        const blocks = Array.isArray(msg.content) ? msg.content : [msg.content];
        for (const block of blocks) {
          if (block.type === 'text') {
            const textBlock: Anthropic.TextBlockParam = {
              type: 'text' as const,
              text: sanitizeText(block.text),
            };
            // 传递 cache_control 标记
            if (block.cache_control) {
              textBlock.cache_control = block.cache_control;
            }
            systemBlocks.push(textBlock);
          }
          // system 消息中的非 text 块（如 tool_use / tool_result）忽略
        }
      } else if (msg.role === 'user' || msg.role === 'assistant') {
        const content = Array.isArray(msg.content) ? msg.content : [msg.content];
        // 2026-11-26：Anthropic Messages API 只在 **user** 侧接受 image block；
        // assistant 侧带图会被 400。这里降级为文本占位而不是原样发（也不是静默丢）——
        // 11-08 的教训是"漏了不报错"比报错更糟。
        const normalized = msg.role === 'assistant'
          ? content.map((b) => (b.type === 'image'
              ? {
                  type: 'text' as const,
                  text: b.source.type === 'base64'
                    ? `[Image: ${b.source.media_type}]`
                    : `[Image URL: ${b.source.url}]`,
                }
              : b))
          : content;
        filteredMessages.push({
          role: msg.role,
          content: this.convertContentBlocks(normalized),
        });
      }
    }

    // 构建 system 参数
    let system: string | Anthropic.TextBlockParam[] | undefined;
    if (systemBlocks.length > 0) {
      // 检查是否有任何 block 带有 cache_control
      const hasCacheControl = systemBlocks.some((b) => b.cache_control != null);
      if (hasCacheControl) {
        // 有 cache_control 时使用数组格式
        system = systemBlocks;
      } else {
        // 无 cache_control 时使用纯字符串格式
        system = systemBlocks.map((b) => b.text).join('\n\n');
      }
    }

    return { system, messages: filteredMessages };
  }

  /** 将内部 Message[] 转换为 Anthropic MessageParam[]（已废弃，保留兼容） */
  private convertMessages(messages: Message[]): Anthropic.MessageParam[] {
    // 发送边界统一清洗：递归清洗全部将进 API 请求体的字符串（含 tool_use 参数 /
    // thinking 等单点漏网字段），与各 block 内部 sanitizeText 幂等。
    messages = sanitizeStrings(messages);
    return messages
      .filter((msg) => msg.role !== 'system')
      .map((msg) => {
        const content = Array.isArray(msg.content) ? msg.content : [msg.content];
        return {
          role: msg.role as 'user' | 'assistant',
          content: this.convertContentBlocks(content),
        };
      });
  }

  /** 转换内容块，必要时添加 cache_control 标记 */
  private convertContentBlocks(
    blocks: MessageContent[],
  ): Anthropic.ContentBlockParam[] {
    const result: Anthropic.ContentBlockParam[] = [];
    for (let idx = 0; idx < blocks.length; idx++) {
      const block = blocks[idx];
      const isLast = idx === blocks.length - 1;

      switch (block.type) {
        case 'text': {
          const textBlock: Anthropic.TextBlockParam = { type: 'text' as const, text: sanitizeText(block.text) };
          // If the content block already has cache_control (set by composer), pass it through
          if (block.cache_control) {
            textBlock.cache_control = block.cache_control;
          }
          result.push(textBlock);
          break;
        }

        case 'tool_use':
          result.push({
            type: 'tool_use' as const,
            id: block.id,
            name: block.name,
            input: block.input,
          });
          break;

        case 'tool_result': {
          // 2026-11-26：Anthropic 原生支持 tool_result 携带图片块（TextBlockParam | ImageBlockParam）。
          // 2026-12-05：tool_result 是工具产出，必须保真 —— 字符串与文本块都不再 sanitizeText
          // （否则模型把 [token] 当原文写回，静默损坏文件；见 sanitize.ts 注释）。
          // 这里只做结构转换（内部块 → Anthropic block），不改写内容。
          const trContent = typeof block.content === 'string'
            ? block.content
            : block.content.map((b) => (b.type === 'text'
                ? { type: 'text' as const, text: b.text }
                : b as unknown as Anthropic.ImageBlockParam));
          result.push({
            type: 'tool_result' as const,
            tool_use_id: block.tool_use_id,
            content: trContent,
            ...(block.is_error != null ? { is_error: block.is_error } : {}),
          });
          break;
        }

        case 'thinking':
          // Anthropic API 不接受 thinking 块作为输入，跳过
          break;

        case 'image': {
          if (!this.getCapabilities().vision) {
            // 非视觉模型 → 降级为文本占位符
            const src = block.source;
            result.push({
              type: 'text' as const,
              text: src.type === 'base64'
                ? `[Image: ${src.media_type}]`
                : `[Image URL: ${src.url}]`,
            } as Anthropic.TextBlockParam);
          } else {
            const mime = block.source.type === 'base64'
              ? (['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(block.source.media_type)
                  ? block.source.media_type as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'
                  : 'image/png') // fallback: unsupported types → png
              : '';
            const src = block.source.type === 'base64'
              ? { type: 'base64' as const, media_type: mime as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp', data: block.source.data }
              : { type: 'url' as const, url: block.source.url };
            const imgBlock = { type: 'image' as const, source: src } as Anthropic.ImageBlockParam;
            if (block.cache_control) {
              (imgBlock as unknown as Record<string, unknown>).cache_control = block.cache_control;
            }
            result.push(imgBlock);
          }
          break;
        }

        case 'video': {
          const supportsVideo = this.getCapabilities().inputTypes?.includes('video') ?? false;
          const src = block.source;
          if (!supportsVideo || src.type === 'file') {
            // 无视频能力 / 本地文件引用 → 文本占位（抽帧降级在管线层做）
            result.push({
              type: 'text' as const,
              text: src.type === 'file' ? `[Video file: ${src.path} — 需先抽帧/内联再发送]` : `[Video: ${src.type === 'base64' ? src.media_type : src.url}]`,
            } as Anthropic.TextBlockParam);
          } else {
            const mime = ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska'].includes(block.media_type)
              ? block.media_type as 'video/mp4' | 'video/webm' | 'video/quicktime' | 'video/x-matroska'
              : 'video/mp4';
            const videoSrc = src.type === 'base64'
              ? { type: 'base64' as const, media_type: mime, data: src.data }
              : { type: 'url' as const, url: src.url };
            const videoBlock = { type: 'video' as const, source: videoSrc } as unknown as Anthropic.ContentBlockParam;
            if (block.cache_control) {
              (videoBlock as unknown as Record<string, unknown>).cache_control = block.cache_control;
            }
            result.push(videoBlock);
          }
          break;
        }

        case 'audio': {
          // Anthropic 无音频输入能力 → 一律文本占位
          const src = block.source;
          result.push({
            type: 'text' as const,
            text: src.type === 'file' ? `[Audio file: ${src.path}]` : `[Audio: ${src.type === 'base64' ? src.media_type : src.url}]`,
          } as Anthropic.TextBlockParam);
          break;
        }

        default:
          // 兜底：作为 text 块处理
          result.push({ type: 'text' as const, text: JSON.stringify(block) });
          break;
      }
    }
    return result;
  }

  /** 将内部 ToolDefinition[] 转换为 Anthropic Tool[] */
  private convertTools(tools: ToolDefinition[]): Anthropic.Tool[] {
    return tools.map((tool, idx) => {
      const isLast = idx === tools.length - 1;
      const result: Anthropic.Tool = {
        name: tool.name,
        description: tool.description,
        input_schema: tool.input_schema as Anthropic.Tool.InputSchema,
      };
      // Note: cache_control on tools was previously gated behind this.cacheControl.
      // Message-level breakpoints are now handled by context/cache-strategy.ts via composer.
      // Tool-level cache_control is intentionally omitted — Anthropic's 4-breakpoint limit
      // is fully consumed by the 4 Zone-boundary message markers (BP1-BP3b).
      return result;
    });
  }
}

/** 便捷工厂：从 ProviderConfig 创建 AnthropicProvider */
export function createAnthropicProvider(config: ProviderConfig): AnthropicProvider {
  return new AnthropicProvider({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    model: config.model,
    maxOutputTokens: config.maxOutputTokens,
    fields: config.fields,
    sampling: config.sampling,
  });
}
