/**
 * 模型发现（2026-11-30）—— 按 API 类型 + Base URL + Key 请求厂商的模型列表端点。
 *
 * 背景：此前配置提供商只能从静态目录（catalog.ts）选模型；新模型上线 / 中转网关
 * 自带模型时无法发现。本模块对齐 dsh-go 的「获取模型」能力：
 *   · OpenAI 兼容：GET {baseUrl}/models        → { data: [{ id, ... }] }
 *   · Anthropic  ：GET {baseUrl}/v1/models     → { data: [{ id, display_name }] }
 *   · Gemini     ：GET {baseUrl}/v1beta/models → { models: [{ name, displayName, ... }] }
 *
 * 设计约束（对应审计纪律）：
 *   · **apiKey 绝不进日志 / 错误消息** —— 错误只带 URL + HTTP 状态码；
 *   · 超时 15s，失败转 ProviderError（kind 按状态码分类，复用错误分类体系）；
 *   · URL 规范化：去末尾斜杠、剥协议端点后缀、Anthropic 剥 /v1（其 SDK 自己拼 /v1/messages）；
 *   · 裸 URL 404 且非 anthropic ⇒ 补 /v1 重试一次（dsh-go 同款行为）。
 *
 * 与手动输入的关系：本模块是**纯新增能力**。前端「改模型」早已是目录下拉，
 * 历史通道里手填的模型名（可能带厂商前缀）不受影响 —— 消费侧 `getModelInfo`
 * 对未知模型返回 undefined 并回落默认值，discover 只负责"把厂商列的 id 带回来"。
 */
import { ProviderError, type ProviderErrorKind } from './errors.js';
import { PROVIDER_META } from './provider-meta.js';

/** 发现到的一个模型（厂商返回的字段尽量保留，拿不到就留空，不猜） */
export interface DiscoveredModel {
  id: string;
  name?: string;
  /** 上下文窗口（token） */
  contextWindow?: number;
  /** 单次最大输出（token） */
  maxOutputTokens?: number;
  /** 输入模态（text / image / audio / video） */
  input?: ('text' | 'image' | 'audio' | 'video')[];
  /** 是否支持推理 / 思考 */
  reasoning?: boolean;
  /** 思考档位（如 ['low','high','max']；DeepSeek 风格 effort.supported_levels） */
  thinkingLevels?: string[];
  /** 是否支持工具调用 */
  tools?: boolean;
  /** 是否支持结构化输出 */
  structuredOutput?: boolean;
  /** 价格（每 1M token，美元；拿不到就不填） */
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  /** 模型类型（chat / embedding / …；embedding 会被过滤掉） */
  type?: string;
}

export interface DiscoverOptions {
  /** 厂商类型（'openai' / 'anthropic' / 'gemini' / 'compatible' …） */
  providerType: string;
  /** Base URL（可带协议端点后缀，内部会规范化） */
  baseUrl: string;
  /** API Key（可选：本地 / 免鉴权网关只填 URL 即可；有 key 才带鉴权头） */
  apiKey?: string;
  /** 额外请求头（中转网关鉴权等） */
  headers?: Record<string, string>;
  /** 超时毫秒（默认 15000） */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

type Protocol = 'openai' | 'anthropic' | 'gemini';

/**
 * 协议判定：`PROVIDER_META[type].protocol` 是单一真源（openai / anthropic）；
 * gemini 是 Google 专有协议，按 type 特判。
 */
export function protocolOf(providerType: string): Protocol {
  if (providerType === 'gemini') return 'gemini';
  return PROVIDER_META[providerType]?.protocol === 'anthropic' ? 'anthropic' : 'openai';
}

/**
 * 规范化 Base URL（仿 dsh-go 的 normalizeBaseUrl）。
 *
 * 用户粘完整端点（`https://api.openai.com/v1/chat/completions`）也能用：
 * 剥掉协议端点后缀；Anthropic 额外剥末尾 `/v1`（其 SDK 自己拼 `/v1/messages`）。
 */
export function normalizeBaseUrl(raw: string, protocol: Protocol): string {
  let url = raw.trim().replace(/\/+$/, '');
  const patterns: Record<Protocol, RegExp | null> = {
    openai: /\/chat\/completions$/i,
    anthropic: /\/(?:v1\/)?messages$/i,
    gemini: /\/(?:v1beta|v1)$/i,
  };
  const pattern = patterns[protocol];
  if (pattern) {
    const m = pattern.exec(url);
    if (m) url = url.slice(0, url.length - m[0].length);
  }
  if (protocol === 'anthropic' && /\/v1$/i.test(url)) {
    url = url.slice(0, -3);
  }
  return url;
}

/** HTTP 状态码 → ProviderErrorKind（复用 errors.ts 的分类体系） */
function kindOfStatus(status: number): ProviderErrorKind {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status === 400 || status === 413) return 'invalid_request';
  if (status >= 500) return 'server';
  return 'unknown';
}

/**
 * 发现失败错误（2026-11-30）—— 区分「该服务不支持模型列表」与「其他失败」：
 *   · 404 / 405 / 501 ⇒ 消息带 `unsupported` 标记（前端据此引导手动添加模型）；
 *   · 其余按状态码分类（401/403 auth、429 rate_limit、5xx server …）。
 */
function discoveryError(url: string, status: number): ProviderError {
  if (status === 404 || status === 405 || status === 501) {
    return new ProviderError(
      `model discovery unsupported: ${url} answered ${status}`,
      'invalid_request',
      { status },
    );
  }
  return new ProviderError(
    `model discovery failed: ${url} answered ${status}`,
    kindOfStatus(status),
    { status },
  );
}

/** 该错误是否表示「该服务不支持模型列表接口」（前端据此引导手动添加） */
export function isDiscoveryUnsupported(err: unknown): boolean {
  return (
    err instanceof ProviderError &&
    (err.status === 404 || err.status === 405 || err.status === 501)
  );
}

/**
 * 构造请求（URL + headers）—— 供 discover 与测试共用。
 *
 * key 可选（2026-11-30）：Ollama / LM Studio / 本地 vLLM / 内网网关的 `/models`
 * 不校验密钥，只填 URL 即可。有 key 才带鉴权头，没有就不带（让服务自己决定 401 还是放行）。
 */
export function buildRequest(
  protocol: Protocol,
  baseUrl: string,
  apiKey: string,
  headers?: Record<string, string>,
): { url: string; headers: Record<string, string> } {
  const h: Record<string, string> = { ...headers };
  if (protocol === 'anthropic') {
    if (apiKey) h['x-api-key'] = apiKey;
    h['anthropic-version'] = '2023-06-01';
    return { url: `${baseUrl}/v1/models`, headers: h };
  }
  if (protocol === 'gemini') {
    const keyPart = apiKey
      ? `${baseUrl.includes('?') ? '&' : '?'}key=${encodeURIComponent(apiKey)}`
      : '';
    return { url: `${baseUrl}/v1beta/models${keyPart}`, headers: h };
  }
  if (apiKey) h['authorization'] = `Bearer ${apiKey}`;
  return { url: `${baseUrl}/models`, headers: h };
}

/** 从响应体提取模型数组（容错：`{data}` / `{models}` / 数组本身） */
function extractList(body: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(body)) return body as Array<Record<string, unknown>>;
  const obj = body as { data?: unknown; models?: unknown } | null;
  if (obj && Array.isArray(obj.data)) return obj.data as Array<Record<string, unknown>>;
  if (obj && Array.isArray(obj.models)) return obj.models as Array<Record<string, unknown>>;
  return [];
}

/** 安全取数字（NaN/Infinity 视为未提供） */
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** 安全取布尔 */
function bool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

/** 字符串数组（过滤非字符串项） */
function strList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === 'string');
  return out.length ? out : undefined;
}

/** 模态列表（只保留已知模态） */
function modalities(v: unknown): ('text' | 'image' | 'audio' | 'video')[] | undefined {
  const list = strList(v);
  if (!list) return undefined;
  const allowed = new Set(['text', 'image', 'audio', 'video']);
  const out = list.filter((x): x is 'text' | 'image' | 'audio' | 'video' => allowed.has(x));
  return out.length ? out : undefined;
}

/**
 * 解析响应体 → DiscoveredModel[]。
 *
 * 充分利用各厂商 `/models` 返回的配置（2026-11-30）：
 *   · 嵌套 limit（OpenRouter/OpenCode）：`{context, input, output}`；
 *   · capabilities（OpenRouter/OpenCode）：`{tools:{supported}, reasoning:{supported}, structured_output}`；
 *   · modalities（OpenRouter/OpenCode）：`{input:[...]}`；input_modalities（DeepSeek）：`[...]`；
 *   · effort（DeepSeek）：`{supported_levels:['low','high','max']}`；
 *   · cost（OpenRouter/OpenCode）：`{text:{input:{price},output:{price}}}` 或 `{input,output}`；
 *   · 顶层字段：`context_window` / `max_output_tokens` / `inputTokenLimit` / `outputTokenLimit`。
 *
 * 容错：`{data}` / `{models}` / 直接数组；空 id 丢弃；embedding 等非 chat 模型过滤。
 */
export function parseModels(protocol: Protocol, body: unknown): DiscoveredModel[] {
  const list = extractList(body);
  return list
    .map((m): DiscoveredModel | null => {
      const rawId =
        typeof m.id === 'string' && m.id
          ? m.id
          : typeof m.name === 'string' && m.name
            ? m.name
            : '';
      const id = protocol === 'gemini' ? rawId.replace(/^models\//, '') : rawId;
      if (!id) return null;

      const type = typeof m.type === 'string' ? m.type : undefined;
      // embedding 等非 chat 模型不进选择列表（用户选了也用不了）
      if (type && type !== 'chat' && type !== 'text') return null;

      const limit = (m.limit ?? {}) as Record<string, unknown>;
      const caps = (m.capabilities ?? {}) as Record<string, unknown>;
      const toolsCaps = (caps.tools ?? {}) as Record<string, unknown>;
      const reasoningCaps = (caps.reasoning ?? {}) as Record<string, unknown>;
      const effort = (m.effort ?? {}) as Record<string, unknown>;
      const costRaw = (m.cost ?? {}) as Record<string, unknown>;
      const textCost = (costRaw.text ?? {}) as Record<string, unknown>;
      const textInput = (textCost.input ?? {}) as Record<string, unknown>;
      const textOutput = (textCost.output ?? {}) as Record<string, unknown>;
      const cacheCost = (textInput.cache ?? {}) as Record<string, unknown>;

      const thinkingLevels = strList(effort.supported_levels);
      const costInput = num(textInput.price) ?? num(costRaw.input);
      const costOutput = num(textOutput.price) ?? num(costRaw.output);
      const costRead = num(cacheCost.read);
      const costWrite = num(cacheCost.write);
      const cost =
        costInput !== undefined || costOutput !== undefined || costRead !== undefined || costWrite !== undefined
          ? {
              ...(costInput !== undefined ? { input: costInput } : {}),
              ...(costOutput !== undefined ? { output: costOutput } : {}),
              ...(costRead !== undefined ? { cacheRead: costRead } : {}),
              ...(costWrite !== undefined ? { cacheWrite: costWrite } : {}),
            }
          : undefined;

      return {
        id,
        name:
          typeof m.display_name === 'string'
            ? m.display_name
            : typeof m.displayName === 'string'
              ? m.displayName
              : undefined,
        contextWindow:
          num(m.context_window) ?? num(limit.context) ?? num(m.inputTokenLimit) ?? num(limit.input),
        maxOutputTokens: num(m.max_output_tokens) ?? num(limit.output) ?? num(m.outputTokenLimit),
        input:
          modalities(m.input_modalities) ??
          modalities((m.modalities as { input?: unknown } | undefined)?.input),
        reasoning: bool(reasoningCaps.supported) ?? (thinkingLevels ? true : undefined),
        thinkingLevels,
        tools: bool(toolsCaps.supported),
        structuredOutput: bool(caps.structured_output),
        cost,
        type,
      };
    })
    .filter((m): m is DiscoveredModel => m !== null);
}

/** 单次请求（超时 + 状态码错误；错误消息不含 apiKey） */
async function fetchModels(
  protocol: Protocol,
  baseUrl: string,
  apiKey: string,
  headers: Record<string, string> | undefined,
  timeoutMs: number,
): Promise<DiscoveredModel[]> {
  const { url, headers: h } = buildRequest(protocol, baseUrl, apiKey, headers);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetch(url, { method: 'GET', headers: h, signal: controller.signal });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 超时（AbortError）与网络失败都归 network；消息只带 URL 与原因，不带 key
      throw new ProviderError(`model discovery failed: ${url} (${msg})`, 'network');
    }
    if (!res.ok) {
      throw discoveryError(url, res.status);
    }
    let body: unknown;
    try {
      body = (await res.json()) as unknown;
    } catch {
      // 非 JSON 响应（网关返回 HTML 错误页等）——按 invalid_request 处理，不崩
      throw new ProviderError(
        `model discovery failed: ${url} returned non-JSON response`,
        'invalid_request',
        { status: res.status },
      );
    }
    return parseModels(protocol, body);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 模型发现主函数。
 *
 * 404 且「裸 URL」（path 为空或 /）且非 anthropic ⇒ 补 `/v1` 重试一次：
 * 很多 OpenAI 兼容网关的 base 是 `https://host`，`/models` 在 `/v1/models` 下。
 */
export async function discoverModels(opts: DiscoverOptions): Promise<DiscoveredModel[]> {
  const { providerType } = opts;
  // key 可选（2026-11-30）：本地 / 免鉴权网关只填 URL；有 key 才带鉴权头（见 buildRequest）
  const apiKey = opts.apiKey ?? '';
  const protocol = protocolOf(providerType);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const baseUrl = normalizeBaseUrl(opts.baseUrl, protocol);

  let bare = false;
  try {
    bare = new URL(baseUrl).pathname.replace(/\/+$/, '') === '';
  } catch {
    throw new ProviderError(`model discovery failed: invalid base URL "${opts.baseUrl}"`, 'invalid_request');
  }

  try {
    return await fetchModels(protocol, baseUrl, apiKey, opts.headers, timeoutMs);
  } catch (err) {
    if (
      err instanceof ProviderError &&
      err.status === 404 &&
      protocol !== 'anthropic' &&
      bare
    ) {
      try {
        return await fetchModels(protocol, `${baseUrl}/v1`, apiKey, opts.headers, timeoutMs);
      } catch {
        throw err;
      }
    }
    throw err;
  }
}
