/**
 * 模型发现测试（2026-11-30）。
 *
 * 重点覆盖**兼容性**：
 *   · 三种协议（OpenAI 兼容 / Anthropic / Gemini）的 URL、鉴权头、解析；
 *   · 供应商未提供 `/models`（404/405/501）⇒ `isDiscoveryUnsupported` 可识别，
 *     前端据此引导手动添加，而不是把「不支持」当「鉴权失败」；
 *   · 非标准响应体（`{models}` / 直接数组）也能解析；
 *   · 非 JSON 响应、超时、空列表都不崩；
 *   · apiKey 绝不进错误消息。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  discoverModels,
  normalizeBaseUrl,
  protocolOf,
  buildRequest,
  parseModels,
  isDiscoveryUnsupported,
} from './discover.js';
import { ProviderError } from './errors.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stubFetch(impl: (url: string, init?: RequestInit) => Promise<Response>) {
  const fn = vi.fn(impl);
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('protocolOf', () => {
  it('anthropic / gemini / 其余按 openai 兼容', () => {
    expect(protocolOf('anthropic')).toBe('anthropic');
    expect(protocolOf('gemini')).toBe('gemini');
    expect(protocolOf('openai')).toBe('openai');
    expect(protocolOf('deepseek')).toBe('openai');
    expect(protocolOf('some-gateway')).toBe('openai');
  });
});

describe('normalizeBaseUrl', () => {
  it('openai：剥 /chat/completions 后缀', () => {
    expect(normalizeBaseUrl('https://api.openai.com/v1/chat/completions', 'openai')).toBe(
      'https://api.openai.com/v1',
    );
    expect(normalizeBaseUrl('https://api.openai.com/v1/', 'openai')).toBe('https://api.openai.com/v1');
  });

  it('anthropic：剥 /messages 与末尾 /v1', () => {
    expect(normalizeBaseUrl('https://api.anthropic.com/v1/messages', 'anthropic')).toBe(
      'https://api.anthropic.com',
    );
    expect(normalizeBaseUrl('https://api.anthropic.com/v1', 'anthropic')).toBe(
      'https://api.anthropic.com',
    );
  });

  it('gemini：剥 /v1beta', () => {
    expect(
      normalizeBaseUrl('https://generativelanguage.googleapis.com/v1beta', 'gemini'),
    ).toBe('https://generativelanguage.googleapis.com');
  });
});

describe('buildRequest', () => {
  it('openai：/models + Bearer', () => {
    const r = buildRequest('openai', 'https://api.openai.com/v1', 'sk-x');
    expect(r.url).toBe('https://api.openai.com/v1/models');
    expect(r.headers.authorization).toBe('Bearer sk-x');
  });

  it('anthropic：/v1/models + x-api-key + version', () => {
    const r = buildRequest('anthropic', 'https://api.anthropic.com', 'sk-ant');
    expect(r.url).toBe('https://api.anthropic.com/v1/models');
    expect(r.headers['x-api-key']).toBe('sk-ant');
    expect(r.headers['anthropic-version']).toBe('2023-06-01');
    expect(r.headers.authorization).toBeUndefined();
  });

  it('gemini：/v1beta/models?key=', () => {
    const r = buildRequest('gemini', 'https://generativelanguage.googleapis.com', 'AIza-x');
    expect(r.url).toBe('https://generativelanguage.googleapis.com/v1beta/models?key=AIza-x');
  });

  it('自定义 headers 透传', () => {
    const r = buildRequest('openai', 'https://gw.example.com', 'k', { 'x-opencode-session': 's1' });
    expect(r.headers['x-opencode-session']).toBe('s1');
  });

  it('无 key：不带鉴权头（OpenAI / Anthropic / Gemini）', () => {
    const o = buildRequest('openai', 'https://gw.example.com', '');
    expect(o.headers.authorization).toBeUndefined();
    const a = buildRequest('anthropic', 'https://api.anthropic.com', '');
    expect(a.headers['x-api-key']).toBeUndefined();
    expect(a.headers['anthropic-version']).toBe('2023-06-01');
    const g = buildRequest('gemini', 'https://generativelanguage.googleapis.com', '');
    expect(g.url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
  });
});

describe('parseModels：响应体容错', () => {
  it('标准 OpenAI {data:[{id}]}', () => {
    const models = parseModels('openai', { data: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }] });
    expect(models.map((m) => m.id)).toEqual(['gpt-4o', 'gpt-4o-mini']);
  });

  it('非标准网关 {models:[{id}]} 也能解析', () => {
    const models = parseModels('openai', { models: [{ id: 'custom-model' }] });
    expect(models.map((m) => m.id)).toEqual(['custom-model']);
  });

  it('直接返回数组也能解析', () => {
    const models = parseModels('openai', [{ id: 'a' }, { id: 'b' }]);
    expect(models.map((m) => m.id)).toEqual(['a', 'b']);
  });

  it('Gemini {models:[{name:"models/x"}]} → 去前缀 + 元数据', () => {
    const models = parseModels('gemini', {
      models: [{ name: 'models/gemini-pro', displayName: 'Gemini Pro', inputTokenLimit: 128000, outputTokenLimit: 8192 }],
    });
    expect(models).toEqual([
      { id: 'gemini-pro', name: 'Gemini Pro', contextWindow: 128000, maxOutputTokens: 8192 },
    ]);
  });

  it('空 id 一律丢弃（防污染通道）', () => {
    const models = parseModels('openai', { data: [{ id: '' }, {}, { id: 'ok' }] });
    expect(models.map((m) => m.id)).toEqual(['ok']);
  });

  it('空列表返回空数组（不报错）', () => {
    expect(parseModels('openai', { data: [] })).toEqual([]);
    expect(parseModels('openai', null)).toEqual([]);
  });

  it('OpenCode/OpenRouter 风格：嵌套 limit + capabilities + cost + modalities', () => {
    const models = parseModels('openai', {
      data: [
        {
          id: 'big-pickle',
          name: 'Big Pickle',
          type: 'chat',
          modalities: { input: ['text'], output: ['text'] },
          capabilities: {
            tools: { supported: true },
            reasoning: { supported: true },
            structured_output: true,
          },
          limit: { context: 200000, input: 160000, output: 32000 },
          cost: {
            text: {
              input: { price: 0.5, cache: { read: 0.1, write: 0.2 } },
              output: { price: 1.5 },
            },
          },
        },
      ],
    });
    expect(models[0]).toMatchObject({
      id: 'big-pickle',
      contextWindow: 200000,
      maxOutputTokens: 32000,
      input: ['text'],
      tools: true,
      reasoning: true,
      structuredOutput: true,
      cost: { input: 0.5, output: 1.5, cacheRead: 0.1, cacheWrite: 0.2 },
      type: 'chat',
    });
  });

  it('DeepSeek 风格：input_modalities + effort 档位', () => {
    const models = parseModels('openai', {
      data: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek-V4.1-Flash',
          context_window: 1048576,
          max_output_tokens: 393216,
          input_modalities: ['text', 'image'],
          effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' },
        },
      ],
    });
    expect(models[0]).toMatchObject({
      id: 'deepseek-flash',
      contextWindow: 1048576,
      maxOutputTokens: 393216,
      input: ['text', 'image'],
      reasoning: true,
      thinkingLevels: ['low', 'high', 'max'],
    });
  });

  it('embedding 模型被过滤（不进选择列表）', () => {
    const models = parseModels('openai', {
      data: [
        { id: 'text-embedding-3-small', type: 'embedding' },
        { id: 'gpt-4o', type: 'chat' },
      ],
    });
    expect(models.map((m) => m.id)).toEqual(['gpt-4o']);
  });
});

describe('discoverModels：成功路径', () => {
  it('OpenAI 兼容：请求 /models 并解析', async () => {
    const fetchMock = stubFetch(async () => jsonResponse({ data: [{ id: 'gpt-4o' }] }));
    const models = await discoverModels({
      providerType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
    });
    expect(models.map((m) => m.id)).toEqual(['gpt-4o']);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/models');
    expect((init as RequestInit).headers).toMatchObject({ authorization: 'Bearer sk-test' });
  });

  it('Anthropic：请求 /v1/models + x-api-key', async () => {
    const fetchMock = stubFetch(async () =>
      jsonResponse({ data: [{ id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5' }] }),
    );
    const models = await discoverModels({
      providerType: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant',
    });
    expect(models).toEqual([{ id: 'claude-sonnet-5', name: 'Claude Sonnet 5' }]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/models');
    expect((init as RequestInit).headers).toMatchObject({ 'x-api-key': 'sk-ant' });
  });

  it('Gemini：请求 /v1beta/models?key=', async () => {
    const fetchMock = stubFetch(async () =>
      jsonResponse({ models: [{ name: 'models/gemini-2.5-pro', inputTokenLimit: 1048576 }] }),
    );
    const models = await discoverModels({
      providerType: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'AIza',
    });
    expect(models[0]).toMatchObject({ id: 'gemini-2.5-pro', contextWindow: 1048576 });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models?key=AIza',
    );
  });
});

describe('discoverModels：兼容「未提供 /models」的供应商', () => {
  it('404 裸 URL ⇒ 补 /v1 重试一次', async () => {
    const fetchMock = stubFetch(async (url) => {
      if (url.endsWith('/v1/models')) return jsonResponse({ data: [{ id: 'm1' }] });
      return jsonResponse({ error: 'not found' }, 404);
    });
    const models = await discoverModels({
      providerType: 'compatible',
      baseUrl: 'https://gw.example.com',
      apiKey: 'k',
    });
    expect(models.map((m) => m.id)).toEqual(['m1']);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      'https://gw.example.com/models',
      'https://gw.example.com/v1/models',
    ]);
  });

  it('404 非裸 URL ⇒ 不重试，标记 unsupported', async () => {
    stubFetch(async () => jsonResponse({ error: 'not found' }, 404));
    const err = await discoverModels({
      providerType: 'compatible',
      baseUrl: 'https://gw.example.com/api',
      apiKey: 'k',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).status).toBe(404);
    expect(isDiscoveryUnsupported(err)).toBe(true);
    expect((err as Error).message).toContain('unsupported');
  });

  it('405 / 501 ⇒ 同样标记 unsupported（不重试）', async () => {
    for (const status of [405, 501]) {
      vi.unstubAllGlobals();
      stubFetch(async () => jsonResponse({}, status));
      const err = await discoverModels({
        providerType: 'compatible',
        baseUrl: 'https://gw.example.com',
        apiKey: 'k',
      }).catch((e: unknown) => e);
      expect(isDiscoveryUnsupported(err), `status ${status}`).toBe(true);
    }
  });

  it('anthropic 404 不补 /v1（其端点已含 /v1）', async () => {
    const fetchMock = stubFetch(async () => jsonResponse({}, 404));
    const err = await discoverModels({
      providerType: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'k',
    }).catch((e: unknown) => e);
    expect(isDiscoveryUnsupported(err)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('discoverModels：其他失败形态', () => {
  it('401 ⇒ auth kind，消息带状态码、不含 apiKey', async () => {
    stubFetch(async () => jsonResponse({ error: 'unauthorized' }, 401));
    const err = await discoverModels({
      providerType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-secret-value',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe('auth');
    expect((err as Error).message).toContain('401');
    expect((err as Error).message).not.toContain('sk-secret-value');
  });

  it('非 JSON 响应 ⇒ invalid_request，不崩', async () => {
    stubFetch(async () => new Response('<html>error</html>', { status: 200 }));
    const err = await discoverModels({
      providerType: 'openai',
      baseUrl: 'https://gw.example.com/v1',
      apiKey: 'k',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe('invalid_request');
    expect((err as Error).message).toContain('non-JSON');
  });

  it('无 apiKey ⇒ 正常请求（本地/免鉴权网关只填 URL）', async () => {
    const fetchMock = stubFetch(async () => jsonResponse({ data: [{ id: 'local-model' }] }));
    const models = await discoverModels({
      providerType: 'openai',
      baseUrl: 'http://localhost:11434/v1',
    });
    expect(models.map((m) => m.id)).toEqual(['local-model']);
    const [, init] = fetchMock.mock.calls[0];
    expect((init as RequestInit).headers).not.toHaveProperty('authorization');
  });

  it('超时 ⇒ network 错误', async () => {
    stubFetch(
      () =>
        new Promise<Response>((_resolve, reject) => {
          // 模拟挂起：收到 abort 时 reject（与真实 fetch 行为一致）
          setTimeout(() => reject(new DOMException('aborted', 'AbortError')), 200);
        }),
    );
    const err = await discoverModels({
      providerType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'k',
      timeoutMs: 20,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe('network');
  });

  it('200 但空列表 ⇒ 返回 []（前端提示手动添加，不报错）', async () => {
    stubFetch(async () => jsonResponse({ data: [] }));
    const models = await discoverModels({
      providerType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'k',
    });
    expect(models).toEqual([]);
  });
});
