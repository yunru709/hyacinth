import { randomUUID } from 'node:crypto';
import OpenAI from 'openai';
import type {
  Message,
  StreamEvent,
  ProviderType,
  ToolDefinition,
  MessageContent,
  ThinkingContent,
} from '../types.js';
import type { Provider, ProviderCapabilities } from './interface.js';
import { getModelInfo } from './catalog.js';
import { resolveModelInfo, type ModelMetaOverride } from './model-info.js';
import type { ReasoningEffort } from './model-types.js';
import {
  buildThinkingParams,
  resolveThinkingStyle,
  type ThinkingStyle,
} from './thinking-style.js';
import { getProviderConfigLoader } from './config.js';
import { toProviderError } from './errors.js';
import { translateFields } from './fields.js';
import type { ProviderFields, ProviderSampling } from './fields.js';
import { recoverToolArguments, logToolArgsWarning } from './tool-args-recovery.js';
import { sanitizeText, sanitizeStrings } from './sanitize.js';
import { toolResultToText } from '../utils/tool-result.js';
import { extractCacheUsage } from './usage-cache.js';
import { dropOrphanToolMessages, dropOrphanToolCalls } from './message-sanitize.js';
import { resolveRoleCapabilities } from './role-capabilities.js';
import { toOpenAIToolChoice, type ToolPolicy } from './tool-policy.js';
import { createLogger, isLogLevelEnabled } from '../logging/logger.js';

const logger = createLogger('provider');

/**
 * 上一次发出的**完整请求体**（JSON 字符串），仅供缓存诊断比对（2026-10-14 临时探针）。
 *
 * 刻意放在**模块级**而非实例级：压缩器 / 旁路 / 子 Agent 各自持有独立的 provider 实例，
 * 只有模块级才能看见它们与主会话调用的**交错** —— 这正是「长 loop 里命中率莫名下掉」
 * 的头号待验假设（交错调用是否挤掉了主会话的缓存块）。
 */
let lastRequestBody: string | null = null;

/** media_type → OpenAI input_audio format（仅支持 wav/mp3，其余归 wav） */
function audioInputFormat(mediaType: string): 'wav' | 'mp3' {
  const m = mediaType.toLowerCase().split('/')[1];
  return m === 'mp3' ? 'mp3' : 'wav';
}

/** OpenAICompatibleProvider 构造选项 */
export interface OpenAICompatibleOptions {
  /** API key */
  apiKey?: string;
  /** 环境变量名（用于自动读取） */
  envKey?: string;
  /** API 基础 URL */
  baseUrl: string;
  /** 环境变量中的 base URL 覆盖 */
  baseUrlEnv?: string;
  /** 默认模型 */
  model: string;
  /** Provider 类型标识 */
  providerType: ProviderType;
  /** 单次请求最大输出 token 数。兼容旧键名 maxTokens。 */
  maxOutputTokens?: number;
  /** @deprecated 使用 maxOutputTokens */
  maxTokens?: number;
  /** 额外的 HTTP 头（如 OpenRouter 要求的 HTTP-Referer / X-Title） */
  headers?: Record<string, string>;
  /** DeepSeek 缓存隔离 ID，区分不同产品的缓存池。默认 "hyacinth"。 */
  userId?: string;
  /** 通用字段（userId 归一入口；工厂层已把 config.userId 并入） */
  fields?: ProviderFields;
  /** 采样参数（temperature/topP/penalties；翻译层注入请求 body） */
  sampling?: ProviderSampling;
  /** 通用字段 → wire 字段名覆盖（JSON 声明厂商 meta.fieldMap 传入） */
  fieldMap?: Partial<Record<keyof ProviderFields, string>>;
  /** 运行时发现的模型元数据（L1 优先级；来自 model.discover 的 /models） */
  modelMeta?: ModelMetaOverride;
  /**
   * 思考模式的接线方式（wire 语义）。缺省 `none` = 不发任何思考字段。
   * 不同上游的开关写法不同（见 `thinking-style.ts`），硬编码某一种必然对不上。
   */
  thinkingStyle?: ThinkingStyle;
}

/**
 * OpenAICompatibleProvider — 通用 OpenAI 兼容 API Provider。
 *
 * 用一个类覆盖所有使用 OpenAI Chat Completions 格式的 Provider：
 *   - Groq (api.groq.com)
 *   - xAI / Grok (api.x.ai)
 *   - Mistral (api.mistral.ai)
 *   - OpenRouter (openrouter.ai)
 *   - Moonshot / Kimi (api.moonshot.cn)
 *   - Volcengine / 火山方舟 (ark.cn-beijing.volces.com)
 *
 * 用法：通过工厂函数设置各自的默认值。
 */
/**
 * 思考强度选项 —— 现在与 catalog 共用同一个类型（`minimal|low|medium|high|max`）。
 *
 * 旧名保留为别名：它是"OpenAI 兼容层透传给上游 reasoning_effort 的值"，
 * 语义上早就不限于 DeepSeek（OpenAI 系的 minimal/low/medium/high 走同一条路）。
 * ⚠️ 具体某家接不接受某个值由上游决定，传错会 400 —— 所以 UI 只对
 * `capabilities.thinking` 的模型放出这组档位。
 */
export type DeepSeekReasoningEffort = ReasoningEffort;

export class OpenAICompatibleProvider implements Provider {
  private client: OpenAI;
  private model: string;
  private maxTokens: number;
  private providerType: ProviderType;
  /** 工具调用策略（2026-11-26）：未设置 ⇒ 不发送任何字段（行为不变） */
  private toolPolicy?: ToolPolicy;
  private thinkingEnabled = false;
  private reasoningEffort: DeepSeekReasoningEffort;
  private userId?: string;
  private sampling?: ProviderSampling;
  private fieldMap?: Partial<Record<keyof ProviderFields, string>>;
  /** 运行时发现的模型元数据（L1；来自 model.discover 的 /models） */
  private modelMeta?: ModelMetaOverride;
  /** 思考接线方式（缺省 none = 不发任何思考字段），见 thinking-style.ts */
  private readonly thinkingStyle: ThinkingStyle;

  constructor(opts: OpenAICompatibleOptions) {
    const apiKey = opts.apiKey ?? (opts.envKey ? process.env[opts.envKey] : undefined);
    if (!apiKey) {
      throw new Error(
        `${opts.providerType} API key is required. Set ${opts.envKey ?? 'API_KEY'} environment variable or pass apiKey.`,
      );
    }

    const baseURL = opts.baseUrlEnv
      ? (process.env[opts.baseUrlEnv] ?? opts.baseUrl)
      : opts.baseUrl;

    this.client = new OpenAI({
      apiKey,
      baseURL,
      ...(opts.headers ? { defaultHeaders: opts.headers } : {}),
      // 2026-11-30 审计修复：关掉 SDK 内建重试（默认 2），只保留外层 resilient 一层。
      maxRetries: 0,
    });
    this.model = opts.model;
    this.modelMeta = opts.modelMeta;
    const modelInfo = resolveModelInfo(opts.providerType, opts.model, opts.modelMeta);
    this.maxTokens = opts.maxOutputTokens                  // ① 临时覆盖
      ?? opts.maxTokens                                    // 向后兼容
      ?? modelInfo?.maxOutputTokens                        // ② 本机模型目录
      ?? 8192;                                              // ③ 兜底
    this.reasoningEffort = modelInfo?.reasoningEffort ?? 'high';
    this.providerType = opts.providerType;
    this.userId = opts.fields?.userId ?? opts.userId; // 缺省兜底在 translateFields（openai 协议）
    this.sampling = opts.sampling ?? modelInfo?.sampling; // 三级兜底：激活配置 → 模型目录默认
    this.fieldMap = opts.fieldMap;
    // 思考接线：**模型级 > 厂商级 > none**。模型级必须能覆盖厂商级 —— 同家网关下
    // 模型对"关闭思考"的接受度可以不同（2026-10-21 实测 commandcode：deepseek-v4.1-flash
    // 必须发 'off' 才关得掉，minimax-m3.1-flash 收到 'off' 直接 400）。
    this.thinkingStyle = resolveThinkingStyle(opts.thinkingStyle, modelInfo?.thinkingStyle);
  }

  getProviderType(): ProviderType {
    return this.providerType;
  }

  /** 运行时发现的模型元数据（L1；来自 model.discover 的 /models） */
  getModelMeta(): ModelMetaOverride | undefined {
    return this.modelMeta;
  }

  getModel(): string {
    return this.model;
  }

  getCapabilities(): ProviderCapabilities {
    const info = resolveModelInfo(this.providerType, this.model, this.modelMeta);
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

  setModel(model: string): void {
    this.model = model;
  }

  setThinking(enabled: boolean, effort?: DeepSeekReasoningEffort): void {
    this.thinkingEnabled = enabled;
    if (effort) this.reasoningEffort = effort;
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
    const params: OpenAI.ChatCompletionCreateParamsStreaming = {
      model: this.model,
      messages: this.convertMessages(messages),
      max_tokens: this.maxTokens,
      stream: true,
      stream_options: { include_usage: true },
    };
    // 通用字段翻译：user_id（DeepSeek 缓存隔离）+ 采样参数（temperature/topP/penalties）
    // 缺省兜底 DEFAULT_USER_ID 在 translateFields 内完成（与旧行为一致，始终发隔离字段）
    const { topLevel } = translateFields(
      'openai',
      { ...this.sampling, userId: this.userId },
      this.fieldMap,
    );
    Object.assign(params as unknown as Record<string, unknown>, topLevel);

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

    // 思考字段 —— 位置必须在**顶层**。曾写成 `extra_body:{thinking:…}`，那是 Python SDK
    // 的参数名：Node SDK 不展开它，wire 上变成未知的嵌套字段，官方读不到（实测确认）。
    // 开/关的写法按厂商 style 分派（见 thinking-style.ts）；缺省 none ⇒ 不发任何字段。
    Object.assign(
      params as unknown as Record<string, unknown>,
      buildThinkingParams(this.thinkingStyle, this.thinkingEnabled, this.reasoningEffort),
    );

    // ── 缓存诊断探针（2026-10-14 临时，验证完可删）─────────────────────────
    // 为什么必须在**这一层**：composer 的 section / msgHashes 只覆盖它自己的产物，
    // 看不见 convertMessages（sanitizeStrings / reasoning_content 注入 / 孤儿 tool 清理）
    // 与 translateFields（user_id 注入）这一层；而 provider 的缓存池正是按 user_id 隔离的。
    // 判据：commonPct ≈ 100 ⇒ 本次请求是上一次的**严格前缀扩展** ⇒ 本地字节无责（provider 侧）；
    // 偏低 ⇒ 本地内容漂移，或中间插入了别的角色（压缩器/旁路/子 Agent）的调用。
    // 默认**关**——只有 `logging.level=debug` 时才启用（`/log debug` 即时开、`/log info` 即时关，无需重启）。
    // 判据：commonPct ≈ 100 却低命中 ⇒ provider 侧无责可查；< 95 ⇒ 本地有漂移源。
    if (isLogLevelEnabled('debug')) {
      const body = JSON.stringify(params);
      const prev = lastRequestBody;
      let common = 0;
      if (prev) {
        const n = Math.min(prev.length, body.length);
        while (common < n && prev.charCodeAt(common) === body.charCodeAt(common)) common += 1;
      }
      lastRequestBody = body;
      logger.debug('request', {
        userId: this.userId ?? '(none)',
        topLevelKeys: Object.keys(topLevel).join(','),
        model: this.model,
        msgs: params.messages.length,
        tools: (params.tools ?? []).length,
        bodyChars: body.length,
        prevChars: prev?.length ?? 0,
        commonChars: common,
        commonPct: prev && prev.length > 0 ? Number(((common / prev.length) * 100).toFixed(1)) : null,
      });
    }

    const toolCallAccumulators = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();

    // 是否收到过 finish_reason。⚠️ 流"自然结束"（异步迭代器 done）**不等于**上游正常收尾：
    // 中转站/网关可能提前关闭连接，此时既没有 finish_reason 也没有 usage 块。
    // 以前这种收尾不留任何痕迹（不 yield STOP ⇒ stopReason 落空 ⇒ finalize 默认成
    // end_turn），是"话说到一半就没了、还完全没有提示"的根因之一（2026-10-07 实测）。
    // 流结束时靠它判断要不要合成 STOP —— 见下方循环后的收尾块。
    let sawFinishReason = false;

    /**
     * 收集并清空已累积的工具调用。
     *
     * 返回数组而非直接 `yield` —— 生成器函数体内，普通闭包不能 yield（语法限制），
     * 因此由调用点拿到数组后逐个 yield。
     *
     * @param cutOff 是否发生在「流被提前掐断」场景（此时参数多半不完整，一律标 incomplete）
     */
    const collectToolCallEvents = (cutOff: boolean): StreamEvent[] => {
      const out: StreamEvent[] = [];
      for (const [, acc] of toolCallAccumulators) {
        const raw = acc.arguments || '';
        const { recovered, complete, error } = recoverToolArguments(raw, acc.name);
        if (!complete) {
          logToolArgsWarning('compatible', acc.name, raw, error);
        }
        // 仍然 emit（保住与 assistant 消息中 tool_use 的配对，也让模型看见自己截断在哪），
        // 但带上 incomplete 标记 —— 是否执行交由消费方裁决，不再默认"允许部分执行"。
        out.push({
          type: 'TOOL_USE',
          id: acc.id,
          name: acc.name,
          input: recovered,
          incomplete: !complete || cutOff,
        });
      }
      toolCallAccumulators.clear();
      return out;
    };

    try {
      const stream = await this.client.chat.completions.create(params, { signal });

      for await (const chunk of stream) {
        const choice = chunk.choices?.[0];

        // usage
        if (chunk.usage) {
          // 缓存字段**按厂商候选名探测**（DeepSeek 官方 prompt_cache_hit_tokens/miss、
          // OpenAI 系 prompt_tokens_details.cached_tokens、以及兼容层里复用的
          // cached_tokens / cache_read_input_tokens）。
          // 历史实现只认 DeepSeek 官方字段名，其他厂商一律取不到 → 全链路 hit/miss 为
          // undefined → TUI 长期显示 `Cache: n/a`。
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

        // reasoning_content (thinking)
        if (
          'reasoning_content' in delta &&
          typeof (delta as any).reasoning_content === 'string'
        ) {
          yield { type: 'THINKING', content: (delta as any).reasoning_content as string };
        }

        // text
        if (delta.content) {
          yield { type: 'TEXT', content: delta.content };
        }

        // tool calls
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
            if (tc.id) acc.id = tc.id;
            if (tc.function?.name) acc.name = tc.function.name;
            if (tc.function?.arguments) acc.arguments += tc.function.arguments;
          }
        }

        // finish_reason
        if (choice.finish_reason) {
          sawFinishReason = true;
          for (const ev of collectToolCallEvents(choice.finish_reason === 'length')) yield ev;
          yield { type: 'STOP', reason: choice.finish_reason };
        }
      }

      // ── 收尾：流自然结束，但全程没收到 finish_reason ⇒ 上游提前断流 ──────────
      // 正常的 OpenAI 兼容流，最后一个 chunk 必带 finish_reason（include_usage 下同时还带
      // usage）。没有它 = 中转站/网关把连接提前关了。此时**必须**合成一个 STOP：
      // 否则 stopReason 落空 ⇒ finalize 的 `state.stopReason || 'end_turn'` 把它当作
      // 正常收尾 ⇒ 截断续写保护（只认 length/max_tokens/incomplete）完全不触发
      // ⇒ 用户侧只看到"话说到一半就没了"，且没有任何提示（2026-10-07 实测事故）。
      // reason 取 'incomplete' 而非 'length'：上游并没有告诉我们为什么停，
      // 把它冒充成"长度截断"会误导用户去 /maxoutput 调上限（白费力气）。
      if (!sawFinishReason) {
        for (const ev of collectToolCallEvents(true)) yield ev;
        yield { type: 'STOP', reason: 'incomplete' };
      }
    } catch (error: unknown) {
      // 2026-11-08：message 一字不变，只挂结构化 kind/status（见 errors.ts 文件头）。
      if (error instanceof OpenAI.APIError) {
        throw toProviderError(`${this.providerType} API error (${error.status}): ${error.message}`, error, {
          providerType: this.providerType,
          status: error.status,
        });
      }
      if (error instanceof Error) {
        throw toProviderError(`${this.providerType} stream error: ${error.message}`, error, {
          providerType: this.providerType,
        });
      }
      throw error;
    }
  }

  // ---- 转换方法 ----

  private convertMessages(messages: Message[]): OpenAI.ChatCompletionMessageParam[] {
    // 发送边界统一清洗：递归清洗全部将进 API 请求体的字符串（含 tool_use 参数 /
    // thinking / reasoning_content 等单点漏网字段），与各 block 内部 sanitizeText 幂等。
    messages = sanitizeStrings(messages);
    const result: OpenAI.ChatCompletionMessageParam[] = [];

    for (const msg of messages) {
      const blocks = Array.isArray(msg.content) ? msg.content : [msg.content];

      // ⚠️ 2026-11-08 修复：此前**没有 system 分支** ⇒ system 消息落进 else 被当 user 发送。
      // 本文件是 11 家 OpenAI 兼容厂商的共用实现（deepseek/openai/groq/xai/mistral/
      // openrouter/moonshot/zhipu/opencode/commandcode/volcengine）⇒ 一次修复覆盖全部。
      // 实测（dist 探针）：改前 roles=["user","user"]，改后 ["system","user"]。
      if (msg.role === 'system') {
        const text = blocks
          .map((b) => (b.type === 'text' ? sanitizeText(b.text) : ''))
          .filter(Boolean)
          .join('');
        // 2026-11-21：角色能力清单（role-capabilities.ts）。本文件服务 11 家中转/兼容厂商，
        // 表里对它们统一声明 supportsDeveloperRole=false ⇒ 仍发 system（行为不变）。
        // 之所以也读表而不是写死 'system'：将来某家中转确认支持 developer 时，
        // 只改表一处，不用回来改这里 —— 这正是 11-08 事故要防的"漏改不报错"。
        if (text) {
          const caps = resolveRoleCapabilities(this.providerType, this.model);
          result.push({ role: caps.supportsDeveloperRole ? 'developer' : 'system', content: text });
        }
        continue;
      }

      if (msg.role === 'assistant') {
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
          } else if (block.type === 'image') {
            // 2026-11-26：assistant 消息里的图片。OpenAI 系只允许 user 侧图片
            // （image_url 必须出现在 user content parts）⇒ 这里不能原样发，但**也不能静默丢**
            // （11-08 事故的教训：漏了不报错比报错更糟）。降级为文本占位 + 留日志。
            const src = block.source;
            textParts.push(src.type === 'base64' ? `[Image: ${src.media_type}]` : `[Image URL: ${src.url}]`);
            logger.warn('assistant 消息含图片，已降级为文本占位', {
              mediaType: src.type === 'base64' ? src.media_type : 'url',
              reason: 'OpenAI 兼容协议不允许 assistant 侧图片',
            });
          }
        }

        const assistantMsg: OpenAI.ChatCompletionAssistantMessageParam = {
          role: 'assistant',
          content: textParts.length > 0 ? textParts.join('') : (toolCalls.length > 0 ? '' : null),
        };
        if (toolCalls.length > 0) {
          assistantMsg.tool_calls = toolCalls;
        }
        // DeepSeek 思考模型的 reasoning_content 回传规则存在**两种矛盾口径**（2026-12-05 标注）：
        //   ① 本处原注释（源自 OpenClaw）：assistant 只有 tool_calls 时不能带
        //      reasoning_content —— "DeepSeek 不接受该组合"；
        //   ② DeepSeek 官方文档（Thinking Mode）：带 tools 的请求，reasoning_content
        //      **必须完整回传**，即使某一轮没有调用工具，否则 API 可能 400。
        // 二者矛盾且**未实测**（报告 3.3.2 亦只给到文档口径）。当前实现是主路径安全的
        // 分支：有 thinking 就回传；无 thinking 且无 tool_calls 补空串；
        // 无 thinking 且有 tool_calls 省略字段。
        // 实测后二选一：若 ② 成立（该分支 400）⇒ 把 else if 改成无条件补 ''；
        // 若 ① 成立 ⇒ 保持现状。**改之前必须先打真请求验证，别凭文档改。**
        if (reasoningContent !== undefined) {
          (assistantMsg as unknown as Record<string, unknown>).reasoning_content = reasoningContent;
        } else if (toolCalls.length === 0) {
          (assistantMsg as unknown as Record<string, unknown>).reasoning_content = '';
        }
        result.push(assistantMsg);
      } else {
        const textParts: string[] = [];
        const toolResults: OpenAI.ChatCompletionToolMessageParam[] = [];
        const imageParts: OpenAI.ChatCompletionContentPartImage[] = [];
        // 多模态视频/音频（OpenAI 兼容系 video_url / input_audio；SDK 类型滞后用 never 桥接）
        const videoParts: OpenAI.ChatCompletionContentPart[] = [];
        const audioParts: OpenAI.ChatCompletionContentPart[] = [];

        for (const block of blocks) {
          if (block.type === 'text') {
            textParts.push(sanitizeText(block.text));
          } else if (block.type === 'tool_result') {
            toolResults.push({
              role: 'tool',
              tool_call_id: block.tool_use_id,
              // 2026-11-26：OpenAI 兼容协议的 tool 消息只接受文本，图片降级为占位
              // 2026-12-05：tool_result 是工具产出，必须保真 —— 不再 sanitizeText
              // （否则模型把 [token] 当原文写回，静默损坏文件；见 sanitize.ts 注释）
              content: toolResultToText(block.content),
            });
          } else if (block.type === 'image') {
            // 非视觉模型 → 降级为文本占位符
            if (!this.getCapabilities().vision) {
              const src = block.source;
              const label = src.type === 'base64'
                ? `[Image: ${src.media_type}]`
                : `[Image URL: ${src.url}]`;
              textParts.push(label);
            } else {
              const url = block.source.type === 'base64'
                ? `data:${block.source.media_type};base64,${block.source.data}`
                : block.source.url;
              imageParts.push({ type: 'image_url', image_url: { url } });
            }
          } else if (block.type === 'video') {
            const supportsVideo = this.getCapabilities().inputTypes?.includes('video') ?? false;
            const url = block.source.type === 'base64'
              ? `data:${block.media_type};base64,${block.source.data}`
              : block.source.type === 'url' ? block.source.url : null;
            if (!supportsVideo || url === null) {
              const label = block.source.type === 'file'
                ? `[Video file: ${block.source.path} — 需先抽帧/内联再发送]`
                : block.source.type === 'base64' ? `[Video: ${block.media_type}]` : `[Video URL: ${block.source.url}]`;
              textParts.push(label);
            } else {
              videoParts.push({
                type: 'video_url',
                video_url: {
                  url,
                  ...(block.sampling?.fps !== undefined ? { fps: block.sampling.fps } : {}),
                  ...(block.sampling?.max_frames !== undefined ? { max_frames: block.sampling.max_frames } : {}),
                },
              } as never);
            }
          } else if (block.type === 'audio') {
            const supportsAudio = this.getCapabilities().inputTypes?.includes('audio') ?? false;
            if (!supportsAudio || block.source.type !== 'base64') {
              const label = block.source.type === 'file'
                ? `[Audio file: ${block.source.path}]`
                : block.source.type === 'base64' ? `[Audio: ${block.media_type}]` : `[Audio URL: ${block.source.url}]`;
              textParts.push(label);
            } else {
              audioParts.push({
                type: 'input_audio',
                input_audio: { data: block.source.data, format: audioInputFormat(block.media_type) },
              } as never);
            }
          }
        }

        // tool_result 必须先于 user content
        result.push(...toolResults);
        if (imageParts.length > 0 || videoParts.length > 0 || audioParts.length > 0) {
          // 有多模态内容时使用数组格式
          const content: OpenAI.ChatCompletionContentPart[] = [
            ...imageParts,
            ...videoParts,
            ...audioParts,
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

// ===== 工厂函数 =====

/** 兼容族工厂参数（apiKey/model/userId + fields/sampling/maxOutputTokens/fieldMap 透传） */
export interface CompatibleFactoryConfig {
  apiKey?: string;
  model?: string;
  /**
   * 自定义端点 —— 覆盖厂商默认 baseUrl。
   *
   * 缺修复：此前各工厂只读 `providers.json` 的 baseUrl，**通道配置里的 baseUrl
   * 被静默丢弃**（走代理 / 反代 / 区域端点时配了不生效）。
   * 优先级：本参数 > providers.json > 硬编码默认。
   */
  baseUrl?: string;
  userId?: string;
  maxOutputTokens?: number;
  fields?: ProviderFields;
  sampling?: ProviderSampling;
  /** 通用字段 → wire 字段名覆盖（映射数据化：providers.json 可配置） */
  fieldMap?: Partial<Record<keyof ProviderFields, string>>;
}

export function createGroqProvider(config?: CompatibleFactoryConfig) {
  const provCfg = getProviderConfigLoader().getProvider('groq');
  return new OpenAICompatibleProvider({
    apiKey: config?.apiKey,
    envKey: 'GROQ_API_KEY',
    baseUrl: config?.baseUrl ?? provCfg?.baseUrl ?? 'https://api.groq.com/openai/v1',
    // ⚠️ 必须用 || 而非 ??：空字符串**不是**合法模型名。
    // 2026-11-08 事故现场：config.json 缺 provider.opencode 段时 model 取到 ''，
    // `??` 不把空串当缺失 ⇒ 一路穿透到请求体 `model: ""` ⇒ 上游 400
    // `model must be a non-empty string`，而 providers.json 里的正确默认值永远用不上。
    model: config?.model || provCfg?.defaultModel || 'unknown',
    providerType: 'groq',
    userId: config?.userId,
    maxOutputTokens: config?.maxOutputTokens,
    fields: config?.fields,
    sampling: config?.sampling,
    fieldMap: config?.fieldMap,
  });
}

/** xAI / Grok */
export function createXAIProvider(config?: CompatibleFactoryConfig) {
  const provCfg = getProviderConfigLoader().getProvider('xai');
  return new OpenAICompatibleProvider({
    apiKey: config?.apiKey,
    envKey: 'XAI_API_KEY',
    baseUrl: config?.baseUrl ?? provCfg?.baseUrl ?? 'https://api.x.ai/v1',
    // ⚠️ 必须用 || 而非 ??：空字符串**不是**合法模型名。
    // 2026-11-08 事故现场：config.json 缺 provider.opencode 段时 model 取到 ''，
    // `??` 不把空串当缺失 ⇒ 一路穿透到请求体 `model: ""` ⇒ 上游 400
    // `model must be a non-empty string`，而 providers.json 里的正确默认值永远用不上。
    model: config?.model || provCfg?.defaultModel || 'unknown',
    providerType: 'xai',
    userId: config?.userId,
    maxOutputTokens: config?.maxOutputTokens,
    fields: config?.fields,
    sampling: config?.sampling,
    fieldMap: config?.fieldMap,
  });
}

/** Mistral AI */
export function createMistralProvider(config?: CompatibleFactoryConfig) {
  const provCfg = getProviderConfigLoader().getProvider('mistral');
  return new OpenAICompatibleProvider({
    apiKey: config?.apiKey,
    envKey: 'MISTRAL_API_KEY',
    baseUrl: config?.baseUrl ?? provCfg?.baseUrl ?? 'https://api.mistral.ai/v1',
    // ⚠️ 必须用 || 而非 ??：空字符串**不是**合法模型名。
    // 2026-11-08 事故现场：config.json 缺 provider.opencode 段时 model 取到 ''，
    // `??` 不把空串当缺失 ⇒ 一路穿透到请求体 `model: ""` ⇒ 上游 400
    // `model must be a non-empty string`，而 providers.json 里的正确默认值永远用不上。
    model: config?.model || provCfg?.defaultModel || 'unknown',
    providerType: 'mistral',
    userId: config?.userId,
    maxOutputTokens: config?.maxOutputTokens,
    fields: config?.fields,
    sampling: config?.sampling,
    fieldMap: config?.fieldMap,
  });
}

/** OpenRouter — 聚合网关（200+ 模型） */
export function createOpenRouterProvider(config?: CompatibleFactoryConfig) {
  const provCfg = getProviderConfigLoader().getProvider('openrouter');
  return new OpenAICompatibleProvider({
    apiKey: config?.apiKey,
    envKey: 'OPENROUTER_API_KEY',
    baseUrl: config?.baseUrl ?? provCfg?.baseUrl ?? 'https://openrouter.ai/api/v1',
    // ⚠️ 必须用 || 而非 ??：空字符串**不是**合法模型名。
    // 2026-11-08 事故现场：config.json 缺 provider.opencode 段时 model 取到 ''，
    // `??` 不把空串当缺失 ⇒ 一路穿透到请求体 `model: ""` ⇒ 上游 400
    // `model must be a non-empty string`，而 providers.json 里的正确默认值永远用不上。
    model: config?.model || provCfg?.defaultModel || 'unknown',
    providerType: 'openrouter',
    userId: config?.userId,
    maxOutputTokens: config?.maxOutputTokens,
    fields: config?.fields,
    sampling: config?.sampling,
    fieldMap: config?.fieldMap,
    headers: {
      'HTTP-Referer': process.env.OPENROUTER_REFERER ?? 'http://localhost:3000',
      'X-Title': process.env.OPENROUTER_TITLE ?? 'Agent',
    },
  });
}

/** Moonshot / Kimi */
export function createMoonshotProvider(config?: CompatibleFactoryConfig) {
  const provCfg = getProviderConfigLoader().getProvider('moonshot');
  return new OpenAICompatibleProvider({
    apiKey: config?.apiKey,
    envKey: 'MOONSHOT_API_KEY',
    baseUrl: config?.baseUrl ?? provCfg?.baseUrl ?? 'https://api.moonshot.cn/v1',
    // ⚠️ 必须用 || 而非 ??：空字符串**不是**合法模型名。
    // 2026-11-08 事故现场：config.json 缺 provider.opencode 段时 model 取到 ''，
    // `??` 不把空串当缺失 ⇒ 一路穿透到请求体 `model: ""` ⇒ 上游 400
    // `model must be a non-empty string`，而 providers.json 里的正确默认值永远用不上。
    model: config?.model || provCfg?.defaultModel || 'unknown',
    providerType: 'moonshot',
    userId: config?.userId,
    maxOutputTokens: config?.maxOutputTokens,
    fields: config?.fields,
    sampling: config?.sampling,
    fieldMap: config?.fieldMap,
  });
}

/** 火山引擎（火山方舟 Ark）— 豆包 / Doubao Seed 系列（OpenAI 兼容协议）。
 *  默认走 Agent/Coding Plan 专属端点 + Plan 专属 Key + Plan 短名模型；
 *  通用 API Key 用户需覆盖 baseUrl（本参数 / VOLCENGINE_BASE_URL / providers.json）
 *  为 https://ark.cn-beijing.volces.com/api/v3 并使用带日期后缀的 Model ID */
export function createVolcengineProvider(config?: CompatibleFactoryConfig) {
  const provCfg = getProviderConfigLoader().getProvider('volcengine');
  return new OpenAICompatibleProvider({
    apiKey: config?.apiKey,
    envKey: 'ARK_API_KEY',
    baseUrl: config?.baseUrl ?? provCfg?.baseUrl ?? 'https://ark.cn-beijing.volces.com/api/plan/v3',
    baseUrlEnv: 'VOLCENGINE_BASE_URL',
    // 兜底只留哨兵：具体模型名属配置（providers.json 的 volcengine.defaultModel）。
    // ⚠️ 注意：volcengine 的名字属**火山 Plan 端点短名体系**（doubao-seed-* / deepseek-v4.1-flash …），
    // 与 DeepSeek 官方的 id（deepseek-flash）不是同一套命名，别互相套用。
    // ⚠️ 必须用 || 而非 ??：空字符串**不是**合法模型名。
    // 2026-11-08 事故现场：config.json 缺 provider.opencode 段时 model 取到 ''，
    // `??` 不把空串当缺失 ⇒ 一路穿透到请求体 `model: ""` ⇒ 上游 400
    // `model must be a non-empty string`，而 providers.json 里的正确默认值永远用不上。
    model: config?.model || provCfg?.defaultModel || 'unknown',
    providerType: 'volcengine',
    userId: config?.userId,
    maxOutputTokens: config?.maxOutputTokens,
    fields: config?.fields,
    sampling: config?.sampling,
    fieldMap: config?.fieldMap,
  });
}

/**
 * OpenCode Zen / Go —— **聚合中转站**（OpenAI 兼容协议）。
 *
 * ⚠️ 与 groq/xai 等"模型原厂"不同：端点背后是第三方聚合，模型清单随上游变动，
 * 可用性不由我们保证。此处只负责"接上线"，模型目录见 MODEL_CATALOG
 * （可被用户 providers.json 的 models 逐 id 覆盖）。
 *
 * ⚠️ Zen 与 Go 是**两套端点 + 两套密钥**：
 *   - Zen（sk-…）→ https://opencode.ai/zen/v1（按量付费）
 *   - Go（oc_sk_…）→ https://opencode.ai/inference/go/openai/v1（订阅制）
 * 用 Go 密钥打 Zen 端点会 402（Insufficient account funds），且只看 `/models`
 * 是发现不了的（GET 会 200）。因此这里按密钥前缀自动选端点，避免重跑 setup /
 * 重置 providers.json 后又落回 Zen 默认值。
 */
const OPENCODE_ZEN_BASE_URL = 'https://opencode.ai/zen/v1';
const OPENCODE_GO_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';

/** OpenCode Go 订阅密钥前缀（oc_sk_…）；Zen 密钥是 sk-… */
export function isOpenCodeGoKey(apiKey: string | undefined): boolean {
  return typeof apiKey === 'string' && apiKey.startsWith('oc_sk_');
}

/**
 * 解析 OpenCode 端点。
 * 自定义 baseUrl（代理 / 反代）优先；仅当未配置或仍是 Zen 默认值时才参与自动切换。
 */
export function resolveOpenCodeBaseUrl(
  configuredBaseUrl: string | undefined,
  apiKey: string | undefined,
): string {
  const isBuiltIn = configuredBaseUrl === undefined
    || configuredBaseUrl === OPENCODE_ZEN_BASE_URL
    || configuredBaseUrl === OPENCODE_GO_BASE_URL;
  if (isBuiltIn && isOpenCodeGoKey(apiKey)) return OPENCODE_GO_BASE_URL;
  return configuredBaseUrl ?? OPENCODE_ZEN_BASE_URL;
}

export function createOpenCodeProvider(config?: CompatibleFactoryConfig) {
  const provCfg = getProviderConfigLoader().getProvider('opencode');
  const envKey = provCfg?.envKey ?? 'OPENCODE_API_KEY';
  const apiKey = config?.apiKey || process.env[envKey];
  return new OpenAICompatibleProvider({
    apiKey,
    envKey,
    baseUrl: resolveOpenCodeBaseUrl(config?.baseUrl ?? provCfg?.baseUrl, apiKey),
    // ⚠️ 必须用 || 而非 ??：空字符串**不是**合法模型名。
    // 2026-11-08 事故现场：config.json 缺 provider.opencode 段时 model 取到 ''，
    // `??` 不把空串当缺失 ⇒ 一路穿透到请求体 `model: ""` ⇒ 上游 400
    // `model must be a non-empty string`，而 providers.json 里的正确默认值永远用不上。
    model: config?.model || provCfg?.defaultModel || 'unknown',
    providerType: 'opencode',
    userId: config?.userId,
    maxOutputTokens: config?.maxOutputTokens,
    fields: config?.fields,
    sampling: config?.sampling,
    fieldMap: config?.fieldMap,
    // OpenCode Go 端点强制要求 x-opencode-session（缺了直接 400），
    // 并要求客户端自报 User-Agent；会话 ID 每个 provider 实例生成一次，
    // 主会话跨轮稳定，便于上游路由与 prompt cache 命中。
    headers: {
      'User-Agent': process.env.OPENCODE_USER_AGENT ?? 'hyacinth',
      'x-opencode-session': process.env.OPENCODE_SESSION_ID ?? randomUUID(),
    },
    // 思考接线从 meta 读（厂商差异的单一声明点，见 thinking-style.ts）：
    // 未声明 → undefined → 构造期归一回 'none'（不发任何字段，保守缺省）
    thinkingStyle: provCfg?.thinkingStyle,
  });
}

/**
 * Command Code (GOAT) —— **聚合中转站**（OpenAI 兼容协议）。
 *
 * 思考接线为 `effort`：该网关只认 `reasoning_effort` 枚举，且**关闭时必须发 'off'**
 * —— DeepSeek 那套顶层 `thinking:{type}` 它不认（发了思考照跑，开关等于没有）。
 * 详见 thinking-style.ts 文件头③，那条实测结论就来自本厂商。
 */
export function createCommandCodeProvider(config?: CompatibleFactoryConfig) {
  const provCfg = getProviderConfigLoader().getProvider('commandcode');
  return new OpenAICompatibleProvider({
    apiKey: config?.apiKey,
    envKey: 'COMMANDCODE_API_KEY',
    baseUrl: config?.baseUrl ?? provCfg?.baseUrl ?? 'https://api.commandcode.ai/provider/v1',
    // ⚠️ 必须用 || 而非 ??：空字符串**不是**合法模型名。
    // 2026-11-08 事故现场：config.json 缺 provider.opencode 段时 model 取到 ''，
    // `??` 不把空串当缺失 ⇒ 一路穿透到请求体 `model: ""` ⇒ 上游 400
    // `model must be a non-empty string`，而 providers.json 里的正确默认值永远用不上。
    model: config?.model || provCfg?.defaultModel || 'unknown',
    providerType: 'commandcode',
    userId: config?.userId,
    maxOutputTokens: config?.maxOutputTokens,
    fields: config?.fields,
    sampling: config?.sampling,
    fieldMap: config?.fieldMap,
    // 兜底 'effort'：即便 loader 未就绪（meta 读不到），本厂商的思考语义也是已知的
    thinkingStyle: provCfg?.thinkingStyle ?? 'effort',
  });
}