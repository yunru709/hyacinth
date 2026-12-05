import OpenAI from 'openai';
import type {
  Message,
  StreamEvent,
  ProviderType,
  ProviderConfig,
  ToolDefinition,
  MessageContent,
  ThinkingContent,
} from '../types.js';
import type { Provider, ProviderCapabilities } from './interface.js';
import { getModelInfo } from './catalog.js';
import { resolveModelInfo, type ModelMetaOverride } from './model-info.js';
import { translateFields } from './fields.js';
import type { ProviderFields, ProviderSampling } from './fields.js';
import { recoverToolArguments, logToolArgsWarning } from './tool-args-recovery.js';
import { sanitizeText, sanitizeStrings } from './sanitize.js';
import { toolResultToText } from '../utils/tool-result.js';
import { extractCacheUsage } from './usage-cache.js';
import { toProviderError } from './errors.js';
import { dropOrphanToolMessages, dropOrphanToolCalls } from './message-sanitize.js';
import { resolveRoleCapabilities } from './role-capabilities.js';
import { toOpenAIToolChoice, type ToolPolicy } from './tool-policy.js';
/** OpenAIProvider 构造选项 */
export interface OpenAIProviderOptions {
  /** 必须提供 apiKey，或通过 OPENAI_API_KEY 环境变量自动读取 */
  apiKey?: string;
  /** 可选自定义 base URL（代理/兼容端点） */
  baseUrl?: string;
  /** 模型名称，默认 gpt-5.5 */
  model?: string;
  /** 运行时发现的模型元数据（L1；来自 model.discover 的 /models） */
  modelMeta?: ModelMetaOverride;
  /** 单次请求最大输出 token 数。兼容旧键名 maxTokens。 */
  maxOutputTokens?: number;
  /** @deprecated 使用 maxOutputTokens */
  maxTokens?: number;
  /** 缓存隔离 ID，区分不同产品的缓存池。默认 "hyacinth"。 */
  userId?: string;
  /** 通用字段（userId 归一入口；工厂层已把 config.userId 并入） */
  fields?: ProviderFields;
  /** 采样参数（temperature/topP/penalties；翻译层注入请求 body） */
  sampling?: ProviderSampling;
  /** 通用字段 → wire 字段名覆盖（映射数据化：providers.json 可配置） */
  fieldMap?: Partial<Record<keyof ProviderFields, string>>;
}

/**
 * OpenAI Provider — 通过 openai SDK 实现流式调用。
 *
 * 支持：
 * - 流式返回 StreamEvent（TEXT / TOOL_USE / USAGE / STOP）
 * - 自动将内部 Message 格式转换为 OpenAI ChatCompletion 格式
 * - 支持 reasoning_content（部分兼容端点用于 thinking 输出）
 */
export class OpenAIProvider implements Provider {
  private client: OpenAI;
  private model: string;
  private maxTokens: number;
  private thinkingEnabled = false;
  /** 工具调用策略（2026-11-26）：未设置 ⇒ 不发送任何字段（行为不变） */
  private toolPolicy?: ToolPolicy;
  private userId?: string;
  private sampling?: ProviderSampling;
  private fieldMap?: Partial<Record<keyof ProviderFields, string>>;
  /** 运行时发现的模型元数据（L1；来自 model.discover 的 /models） */
  private modelMeta?: ModelMetaOverride;

  constructor(opts: OpenAIProviderOptions = {}) {
    const apiKey = opts.apiKey ?? process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error(
        'OpenAI API key is required. Set OPENAI_API_KEY environment variable or pass apiKey in options.',
      );
    }

    this.client = new OpenAI({
      apiKey,
      baseURL: opts.baseUrl ?? process.env.OPENAI_BASE_URL,
      // 2026-11-30 审计修复：SDK 默认 maxRetries=2，与外层 resilient 的重试/降级
      // 叠加成三层放大。统一关掉 SDK 内建重试，只保留外层一层。
      maxRetries: 0,
    });

    // 2026-10-02：移除第三层硬编码模型名（'gpt-5.5'）—— 与 anthropic.ts 同因，
    // 配置的权威只在 providers.json / config.json，代码不复制具体模型名。
    this.model = opts.model?.trim() || 'unknown';
    this.modelMeta = opts.modelMeta;
    const modelInfo = resolveModelInfo('openai', this.model, opts.modelMeta);
    this.maxTokens = opts.maxOutputTokens                          // ① 临时覆盖
      ?? opts.maxTokens                                            // 向后兼容
      ?? modelInfo?.maxOutputTokens                                // ② 模型目录（L1 > L2/L3）
      ?? 8192;                                                      // ③ 兜底
    this.userId = opts.fields?.userId ?? opts.userId; // 缺省兜底在 translateFields（openaiUser 协议）
    this.sampling = opts.sampling ?? modelInfo?.sampling; // 三级兜底：激活配置 → 模型目录默认
    this.fieldMap = opts.fieldMap;
  }

  getProviderType(): ProviderType {
    return 'openai';
  }

  /** 运行时发现的模型元数据（L1；来自 model.discover 的 /models） */
  getModelMeta(): ModelMetaOverride | undefined {
    return this.modelMeta;
  }

  getModel(): string {
    return this.model;
  }

  getCapabilities(): ProviderCapabilities {
    const info = resolveModelInfo('openai', this.model, this.modelMeta);
    return {
      toolCalling: true,
      streaming: true,
      adapterSupport: false,
      maxContextTokens: info?.contextWindow ?? 128000,
      isLocal: false,
      vision: info?.capabilities.vision ?? false,
      inputTypes: info?.capabilities.inputTypes ?? (info?.capabilities.vision ? ['text', 'image'] : ['text']),
    };
  }

  setThinking(enabled: boolean): void {
    this.thinkingEnabled = enabled;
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

  setUserId(userId: string): void {
    this.userId = userId;
  }

  async *createStream(
    messages: Message[],
    tools?: ToolDefinition[],
    signal?: AbortSignal,
  ): AsyncIterable<StreamEvent> {
    // ---- 构建请求参数 ----
    const openaiMessages = this.convertMessages(messages);

    const params: OpenAI.ChatCompletionCreateParamsStreaming = {
      model: this.model,
      messages: openaiMessages,
      max_tokens: this.maxTokens,
      stream: true,
      stream_options: { include_usage: true },
    };

    if (tools && tools.length > 0) {
      params.tools = this.convertTools(tools);
    }

    // 工具调用策略（2026-11-26）：未设置 ⇒ 不发送任何字段（行为不变）
    if (this.toolPolicy?.toolChoice !== undefined) {
      params.tool_choice = toOpenAIToolChoice(this.toolPolicy.toolChoice);
    }
    if (this.toolPolicy?.parallelToolCalls !== undefined) {
      params.parallel_tool_calls = this.toolPolicy.parallelToolCalls;
    }

    // 注：`thinking: {type}` 是 **DeepSeek 私有**扩展，OpenAI 官方并不接受 ——
    // 此前这里无条件发送，等于把别家的私有字段塞给 OpenAI（严格校验会 400）。
    // 该字段的发送职责已收敛到 compatible.ts，且仅对声明支持的厂商生效。
    // 通用字段翻译：user（OpenAI 原生标准字段，滥用检测/按用户限流）+ 采样参数
    const { topLevel } = translateFields(
      'openaiUser',
      { ...this.sampling, userId: this.userId },
      this.fieldMap,
    );
    Object.assign(params as unknown as Record<string, unknown>, topLevel);

    // ---- 流式消费 ----
    // 追踪正在构建的 tool calls（OpenAI 的 tool call 是按 index 分片传输的）
    const toolCallAccumulators = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();

    try {
      const stream = await this.client.chat.completions.create(params, { signal });

      // 是否收到过 finish_reason。⚠️ 流"自然结束"（迭代器 done）≠ 上游正常收尾：
      // 网关可能提前关连接，此时没有 finish_reason（也没有 usage）。不记录它的话
      // stopReason 会落空 ⇒ finalize 默认成 end_turn ⇒ 静默截断（见循环后的合成 STOP）。
      let sawFinishReason = false;
      for await (const chunk of stream) {
        const choice = chunk.choices?.[0];

        // ---- 处理 usage（最后一个 chunk） ----
        if (chunk.usage) {
          // 缓存字段按厂商候选名探测（见 usage-cache.ts；历史只认 DeepSeek 官方字段名
          // → 其他厂商一律 Cache: n/a）
          const cache = extractCacheUsage(chunk.usage, chunk.usage.prompt_tokens);
          yield {
            type: 'USAGE',
            input_tokens: chunk.usage.prompt_tokens,
            output_tokens: chunk.usage.completion_tokens,
            cache_hit_tokens: cache?.hit,
            cache_miss_tokens: cache?.miss,
          };
        }

        if (!choice) continue;

        const delta = choice.delta;

        // ---- 处理 reasoning_content（thinking） ----
        if (
          'reasoning_content' in delta &&
          typeof delta.reasoning_content === 'string'
        ) {
          yield { type: 'THINKING', content: delta.reasoning_content as string };
        }

        // ---- 处理文本内容 ----
        if (delta.content) {
          yield { type: 'TEXT', content: delta.content };
        }

        // ---- 处理 tool calls ----
        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index;
            if (!toolCallAccumulators.has(idx)) {
              toolCallAccumulators.set(idx, {
                id: tc.id ?? '',
                name: tc.function?.name ?? '',
                arguments: '',
              });
            }
            const acc = toolCallAccumulators.get(idx)!;

            // 首个分片包含 id 和 name
            if (tc.id) acc.id = tc.id;
            if (tc.function?.name) acc.name = tc.function.name;
            if (tc.function?.arguments) acc.arguments += tc.function.arguments;
          }
        }

        // ---- 处理 finish_reason ----
        if (choice.finish_reason) {
          // 先 emit 所有累积的 tool_use
          for (const [, acc] of toolCallAccumulators) {
            const raw = acc.arguments || '';
            const { recovered, complete, error } = recoverToolArguments(raw, acc.name);
            if (!complete) {
              logToolArgsWarning('openai', acc.name, raw, error);
            }
            yield {
              type: 'TOOL_USE',
              id: acc.id,
              name: acc.name,
              input: recovered,
              // 参数截断 ⇒ 打标；消费方（stages/llm.ts）据此跳过执行并回注提示，不落半截内容。
              // 此刻 complete 与 finish_reason 同时在手，一次判准（finish_reason 兜住
              // "JSON 恰好合法、但内容其实被截断"这种靠解析看不出来的情况）。
              incomplete: !complete || choice.finish_reason === 'length',
            };
          }
          toolCallAccumulators.clear();

          sawFinishReason = true;
          yield { type: 'STOP', reason: choice.finish_reason };
        }
      }

      // ── 收尾：流自然结束但全程没收到 finish_reason ⇒ 网关提前断流 ──────────
      // 不合成 STOP 的话 stopReason 落空 ⇒ finalize 默认成 end_turn ⇒ 截断续写保护
      // （只认 length/max_tokens/incomplete）不触发 ⇒ 用户侧静默截断、零提示。
      // 未收尾的 tool call 也在这里补发（标 incomplete ⇒ 消费方不会盲执行）。
      if (!sawFinishReason) {
        for (const [, acc] of toolCallAccumulators) {
          const raw = acc.arguments || '';
          const { recovered, complete, error } = recoverToolArguments(raw, acc.name);
          if (!complete) {
            logToolArgsWarning('openai', acc.name, raw, error);
          }
          yield {
            type: 'TOOL_USE',
            id: acc.id,
            name: acc.name,
            input: recovered,
            incomplete: true, // 流被切断 ⇒ 参数必然不可信
          };
        }
        toolCallAccumulators.clear();
        yield { type: 'STOP', reason: 'incomplete' };
      }
    } catch (error: unknown) {
      // 2026-11-08：message **一字不变**（下游 context/compressor.ts:91、mcp/client.ts:199、
      // tools/result-buffer.ts:82 仍在匹配这些字符串），只额外挂结构化 kind/status，
      // 让「上下文超限」从此可被 `kind === 'context_overflow'` 精确识别。见 errors.ts 文件头。
      if (error instanceof OpenAI.APIError) {
        throw toProviderError(`OpenAI API error (${error.status}): ${error.message}`, error, {
          providerType: 'openai',
          status: error.status,
        });
      }
      if (error instanceof Error) {
        throw toProviderError(`OpenAI stream error: ${error.message}`, error, {
          providerType: 'openai',
        });
      }
      throw error;
    }
  }

  // ---- 内部转换方法 ----

  /**
   * 将内部 Message[] 转换为 OpenAI ChatCompletionMessageParam[]。
   *
   * 关键差异：
   * - Anthropic 格式中 tool_result 是 user 消息内的 content block
   * - OpenAI 格式中 tool_result 是独立的 role='tool' 消息
   * - Anthropic 格式中 tool_use 是 assistant 消息内的 content block
   * - OpenAI 格式中 tool_use 是 assistant 消息的 tool_calls 字段
   */
  private convertMessages(
    messages: Message[],
  ): OpenAI.ChatCompletionMessageParam[] {
    // 发送边界统一清洗：递归清洗全部将进 API 请求体的字符串（含 tool_use 参数 /
    // thinking / reasoning_content 等单点漏网字段），与各 block 内部 sanitizeText 幂等。
    messages = sanitizeStrings(messages);
    const result: OpenAI.ChatCompletionMessageParam[] = [];

    for (const msg of messages) {
      const blocks = Array.isArray(msg.content) ? msg.content : [msg.content];

      // ⚠️ 2026-11-08 修复：此前**没有 system 分支** ⇒ system 消息落进 else 被当 user 发送，
      // 整个系统提示词（人设 / Anchor / 系统指令）以"用户发言"的身份送达模型。
      // 损失：指令优先级下降、提示注入抵抗力下降、个别严格端点对首条消息角色更挑剔。
      // 实测（dist 探针）：改前 roles=["user","user"]，改后 ["system","user"]。
      // 注意：OpenAI **Chat Completions 没有"顶层 system 字段"**，system 只能作为
      // messages 里的一条；多条 system 保持原顺序各自成条（不合并，避免改变语义）。
      if (msg.role === 'system') {
        const text = blocks
          .map((b) => (b.type === 'text' ? sanitizeText(b.text) : ''))
          .filter(Boolean)
          .join('');
        // 2026-11-21：角色能力清单（role-capabilities.ts）。gpt-5 / o1 / o3 / codex 等
        // 新模型用 `developer` 传达更高优先级指令；其余模型保持 system（行为不变）。
        // 这里只查表，不自己写判断 —— 差异必须集中在表里，否则漏改不报错（11-08 事故教训）。
        if (text) {
          const caps = resolveRoleCapabilities('openai', this.model);
          result.push({ role: caps.supportsDeveloperRole ? 'developer' : 'system', content: text });
        }
        continue;
      }

      if (msg.role === 'assistant') {
        // ---- assistant 消息 ----
        const textParts: string[] = [];
        const toolCalls: OpenAI.ChatCompletionMessageToolCall[] = [];
        let reasoningContent: string | undefined;

        for (const block of blocks) {
          if (block.type === 'text') {
            textParts.push(sanitizeText(block.text));
          } else if (block.type === 'tool_use') {
            toolCalls.push({
              id: block.id,
              type: 'function',
              function: {
                name: block.name,
                arguments: JSON.stringify(block.input),
              },
            });
          } else if (block.type === 'thinking') {
            reasoningContent = (block as ThinkingContent).thinking;
          }
          // tool_result 不应出现在 assistant 消息中，跳过
        }

        const assistantMsg: OpenAI.ChatCompletionAssistantMessageParam = {
          role: 'assistant',
          content: textParts.length > 0 ? textParts.join('') : (toolCalls.length > 0 ? '' : null),
        };
        if (toolCalls.length > 0) {
          assistantMsg.tool_calls = toolCalls;
        }
        // 思考模型要求 reasoning_content 回传
        // 当 assistant 只有 tool_calls 时不添加，避免 API 冲突
        if (reasoningContent !== undefined) {
          (assistantMsg as unknown as Record<string, unknown>).reasoning_content = reasoningContent;
        } else if (toolCalls.length === 0) {
          (assistantMsg as unknown as Record<string, unknown>).reasoning_content = '';
        }
        result.push(assistantMsg);
      } else {
        // ---- user 消息 ----
        // OpenAI 要求 role='tool' 消息紧跟在 assistant(tool_calls) 之后，
        // 不能被 user 文本消息隔开。因此先推 tool_result，再推 user 文本。
        const textParts: string[] = [];
        const toolResults: OpenAI.ChatCompletionToolMessageParam[] = [];
        const imageParts: OpenAI.ChatCompletionContentPartImage[] = [];

        for (const block of blocks) {
          if (block.type === 'text') {
            textParts.push(sanitizeText(block.text));
          } else if (block.type === 'tool_result') {
            toolResults.push({
              role: 'tool',
              tool_call_id: block.tool_use_id,
              // 2026-11-26：OpenAI Chat Completions 的 tool 消息只接受文本，图片降级为占位
              // 2026-12-05：tool_result 是工具产出，必须保真 —— 不再 sanitizeText
              content: toolResultToText(block.content),
            });
          } else if (block.type === 'image') {
            const url = block.source.type === 'base64'
              ? `data:${block.source.media_type};base64,${block.source.data}`
              : block.source.url;
            imageParts.push({ type: 'image_url', image_url: { url } });
          }
        }

        result.push(...toolResults);
        if (imageParts.length > 0) {
          const content: OpenAI.ChatCompletionContentPart[] = [
            ...imageParts,
            ...(textParts.length > 0 ? [{ type: 'text' as const, text: textParts.join('') }] : []),
          ];
          result.push({ role: 'user', content });
        } else if (textParts.length > 0) {
          result.push({ role: 'user', content: textParts.join('') });
        }
      }
    }

    // 两向兜底：先剥「无回应的 tool_calls」（严格厂商 400 的主因），再丢「无主的 tool」
  return dropOrphanToolMessages(dropOrphanToolCalls(result));
  }

  /** 将内部 ToolDefinition[] 转换为 OpenAI ChatCompletionTool[] */
  private convertTools(tools: ToolDefinition[]): OpenAI.ChatCompletionTool[] {
    return tools.map((tool) => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: sanitizeText(tool.description ?? ''),
        parameters: tool.input_schema,
      },
    }));
  }
}

/** 便捷工厂：从 ProviderConfig 创建 OpenAIProvider */
export function createOpenAIProvider(config: ProviderConfig): OpenAIProvider {
  return new OpenAIProvider({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    model: config.model,
    userId: config.userId,
  });
}
