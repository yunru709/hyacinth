import OpenAI from 'openai';
import type {
  Message,
  StreamEvent,
  ProviderType,
  ToolDefinition,
} from '../types.js';
import type { Provider, ProviderCapabilities } from './interface.js';
import { getLocalProviderConfigLoader } from './local-config.js';
import { recoverToolArguments, logToolArgsWarning } from './tool-args-recovery.js';
import { sanitizeText, sanitizeStrings } from './sanitize.js';
import { toolResultToText } from '../utils/tool-result.js';
import { extractCacheUsage } from './usage-cache.js';
import { dropOrphanToolMessages, dropOrphanToolCalls } from './message-sanitize.js';
import { resolveRoleCapabilities } from './role-capabilities.js';
import { toOpenAIToolChoice, type ToolPolicy } from './tool-policy.js';

/** LocalProvider 构造选项 */
export interface LocalProviderOptions {
  baseUrl?: string;
  model?: string;
  /** 单次请求最大输出 token 数。兼容旧键名 maxTokens。 */
  maxOutputTokens?: number;
  /** @deprecated 使用 maxOutputTokens */
  maxTokens?: number;
  /** 后端类型：ollama | llamacpp。未指定时从 baseUrl 端口自动推断 */
  backend?: 'ollama' | 'llamacpp';
}

/**
 * Local Provider — 通过 OpenAI 兼容协议调用本地推理服务。
 *
 * 主要针对 llama.cpp server 设计，也兼容任何 OpenAI 兼容端点
 * （Ollama / vLLM / LM Studio 等）。
 *
 * 与 OpenAIProvider 的区别：
 *  - 不需要 API key
 *  - 默认地址指向 localhost
 *  - 对连接失败和服务错误做更宽松的处理
 */
export class LocalProvider implements Provider {
  private client: OpenAI;
  private model: string;
  private maxTokens: number;
  /** 工具调用策略（2026-11-26）：未设置 ⇒ 不发送任何字段（行为不变） */
  private toolPolicy?: ToolPolicy;
  private _providerType: ProviderType;

  constructor(opts: LocalProviderOptions = {}) {
    const cfg = getLocalProviderConfigLoader();
    const baseUrl = opts.baseUrl ?? process.env.LOCAL_BASE_URL ?? cfg.baseUrl;
    this.client = new OpenAI({ apiKey: 'local', baseURL: baseUrl, maxRetries: 0 });
    // || 而非 ??：空串不是合法模型名（与 compatible.ts 的 2026-11-08 修复同源）。
    // 通道层对 local 三态会显式传 '' 表示"由本类兜底"，用 ?? 的话 '' 会被当成有效值
    // ⇒ 请求体里 model:"" （或更糟：上游收到 'unknown'）。
    this.model = opts.model?.trim() || process.env.LOCAL_MODEL || cfg.defaultModel;
    this.maxTokens = opts.maxOutputTokens ?? opts.maxTokens ?? cfg.maxOutputTokens ?? cfg.maxTokens ?? 4096;
    // 推断后端类型
    const backend = opts.backend ?? (baseUrl.includes(':11434') ? 'ollama' : 'llamacpp');
    this._providerType = backend === 'ollama' ? 'ollama' as ProviderType : 'llamacpp' as ProviderType;
  }

  getProviderType(): ProviderType {
    return this._providerType;
  }

  getModel(): string {
    return this.model;
  }

  getCapabilities(): ProviderCapabilities {
    return {
      toolCalling: true,
      streaming: true,
      adapterSupport: false,
      maxContextTokens: this.maxTokens,
      isLocal: true,
      vision: true, // Ollama/llama.cpp 均可加载视觉模型，默认开启
      inputTypes: ['text', 'image'],
    };
  }

  setModel(model: string): void {
    this.model = model;
  }

  /**
   * 运行时改单次输出上限（wire 的 max_tokens）。见 Provider 接口说明。
   * NOTE（既有耦合，非本次引入）：本类的 getCapabilities().maxContextTokens 也用 this.maxTokens
   * （见上方），因此调小输出上限会连带把上报的上下文窗口一起调小。改这里前先看那处。
   */
  /** 工具调用策略（2026-11-26）。未设置 ⇒ 不发送任何字段；映射见 tool-policy.ts。 */
  setToolPolicy(policy: ToolPolicy): void {
    this.toolPolicy = policy;
  }

  setMaxOutputTokens(maxOutputTokens: number): void {
    if (!Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) return;
    this.maxTokens = maxOutputTokens;
  }

  setBaseUrl(url: string): void {
    this.client = new OpenAI({
      apiKey: 'local',
      baseURL: url,
      // 2026-11-30 审计修复：同构造处 —— 关掉 SDK 内建重试。
      maxRetries: 0,
    });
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

    const toolCallAccumulators = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();

    try {
      const stream = await this.client.chat.completions.create(params, { signal });

      // 是否收到过 finish_reason。⚠️ 流"自然结束"（迭代器 done）≠ 上游正常收尾：
      // 本地服务/网关可能提前关连接，此时没有 finish_reason（也没有 usage）。
      // 不记录它的话 stopReason 会落空 ⇒ finalize 默认成 end_turn ⇒ 静默截断。
      // 见循环后的合成 STOP（2026-10-07 事故，详见 provider/resilient.ts）。
      let sawFinishReason = false;
      for await (const chunk of stream) {
        const choice = chunk.choices?.[0];

        // usage — 部分本地推理服务不输出，可选
        if (chunk.usage) {
          // 缓存字段按厂商候选名探测（见 usage-cache.ts）
          const cache = extractCacheUsage(chunk.usage, chunk.usage.prompt_tokens);
          yield {
            type: 'USAGE',
            input_tokens: chunk.usage.prompt_tokens ?? 0,
            output_tokens: chunk.usage.completion_tokens ?? 0,
            cache_hit_tokens: cache?.hit,
            cache_miss_tokens: cache?.miss,
          };
        }

        if (!choice) continue;

        const delta = choice.delta;

        // reasoning_content（部分模型导出 thinking）
        if (
          'reasoning_content' in delta &&
          typeof (delta as any).reasoning_content === 'string'
        ) {
          yield { type: 'THINKING', content: (delta as any).reasoning_content as string };
        }

        // 文本内容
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
          for (const [, acc] of toolCallAccumulators) {
            const raw = acc.arguments || '';
            const { recovered, complete, error } = recoverToolArguments(raw, acc.name);
            if (!complete) {
              logToolArgsWarning('local', acc.name, raw, error);
            }
            yield {
              type: 'TOOL_USE',
              id: acc.id,
              name: acc.name,
              input: recovered,
              // 同 openai/compatible：截断打标，交由消费方否决执行。
              incomplete: !complete || choice.finish_reason === 'length',
            };
          }
          toolCallAccumulators.clear();
          sawFinishReason = true;
          yield { type: 'STOP', reason: choice.finish_reason };
        }
      }

      // ── 收尾：流自然结束但全程没收到 finish_reason ⇒ 上游提前断流 ──────────
      // 不合成 STOP 的话 stopReason 落空 ⇒ finalize 默认成 end_turn ⇒ 截断续写保护
      // （只认 length/max_tokens/incomplete）不触发 ⇒ 用户侧静默截断、零提示。
      // 未收尾的 tool call 也在这里补发（标 incomplete ⇒ 消费方不会盲执行）。
      if (!sawFinishReason) {
        for (const [, acc] of toolCallAccumulators) {
          const raw = acc.arguments || '';
          const { recovered, complete, error } = recoverToolArguments(raw, acc.name);
          if (!complete) {
            logToolArgsWarning('local', acc.name, raw, error);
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
      if (error instanceof OpenAI.APIError) {
        // 连接失败（status=undefined）给友好提示
        if (error.status === undefined) {
          throw new Error(
            `Cannot connect to local model at ${this.client.baseURL}. ` +
            'Make sure Ollama / llama.cpp (or another OpenAI-compatible local server) is running.',
          );
        }
        throw new Error(`Local model API error (${error.status}): ${error.message}`);
      }
      if (error instanceof Error) {
        throw new Error(`Local model stream error: ${error.message}`);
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

      if (msg.role === 'assistant') {
        const textParts: string[] = [];
        const toolCalls: OpenAI.ChatCompletionMessageToolCall[] = [];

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
          } else if (block.type === 'image') {
            // 2026-11-26：assistant 侧图片。OpenAI 兼容协议只允许 user 侧图片
            // （image_url 在 user content parts 里）⇒ 不原样发，但**不能静默丢**
            // （11-08 教训：漏了不报错比报错更糟）。降级为文本占位 + 日志。
            const src = block.source;
            textParts.push(src.type === 'base64' ? `[Image: ${src.media_type}]` : `[Image URL: ${src.url}]`);
            console.warn('[local] assistant 消息含图片，已降级为文本占位', {
              mediaType: src.type === 'base64' ? src.media_type : 'url',
            });
          }
        }

        const assistantMsg: OpenAI.ChatCompletionAssistantMessageParam = {
          role: 'assistant',
          content: textParts.length > 0 ? textParts.join('') : null,
        };
        if (toolCalls.length > 0) {
          assistantMsg.tool_calls = toolCalls;
        }
        result.push(assistantMsg);
      } else {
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
              // 2026-11-26：本地后端的 OpenAI 兼容 tool 消息只接受文本，图片降级为占位
              // 2026-12-05：tool_result 是工具产出，必须保真 —— 不再 sanitizeText
              content: toolResultToText(block.content),
            });
          } else if (block.type === 'image') {
            // 仅视觉模型发送图片。LocalProvider 默认为非视觉，视图片为文本占位
            if (this.getCapabilities().vision) {
              const url = block.source.type === 'base64'
                ? `data:${block.source.media_type};base64,${block.source.data}`
                : block.source.url;
              imageParts.push({ type: 'image_url', image_url: { url } });
            } else {
              textParts.push(`[Image: ${block.source.type === 'base64' ? block.source.media_type : 'url'}]`);
            }
          } else if (block.type === 'video' || block.type === 'audio') {
            // 本地模型无视频/音频输入 → 文本占位（抽帧降级在管线层做）
            const src = block.source;
            const kind = block.type === 'video' ? 'Video' : 'Audio';
            textParts.push(src.type === 'file' ? `[${kind} file: ${src.path}]` : `[${kind}: ${src.type === 'base64' ? src.media_type : src.url}]`);
          }
        }

        // 角色能力清单（2026-11-21）：本地后端（llama.cpp / Ollama）在表里统一声明
        // supportsDeveloperRole=false ⇒ 仍发 system。读表而非写死，保证"差异只有一处声明"。
        const systemRole = resolveRoleCapabilities(this.getProviderType(), this.model).supportsDeveloperRole
          ? ('developer' as const)
          : ('system' as const);
        result.push(...toolResults);
        if (imageParts.length > 0) {
          const content: OpenAI.ChatCompletionContentPart[] = [
            ...imageParts,
            ...(textParts.length > 0 ? [{ type: 'text' as const, text: textParts.join('') }] : []),
          ];
          if (msg.role === 'system') {
            result.push({ role: systemRole, content: textParts.join('') });
          } else {
            result.push({ role: 'user', content });
          }
        } else if (textParts.length > 0) {
          if (msg.role === 'system') {
            result.push({ role: systemRole, content: textParts.join('') });
          } else {
            result.push({ role: 'user', content: textParts.join('') });
          }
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

/** 便捷工厂 */
export function createLocalProvider(config: { baseUrl?: string; model?: string } = {}): LocalProvider {
  return new LocalProvider(config);
}