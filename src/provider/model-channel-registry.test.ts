/**
 * ModelChannelRegistry 持久化语义单测（2026-10-02「切了要记住」语义反转）。
 *
 * 背景：`setChannelModel` 原为"仅内存、不落盘"⇒ 切换重启即丢；同时不写回
 * config ⇒ `listChannels()`（配置视角）与实例（运行视角）对同一次切换给出
 * 矛盾答案。现改为**默认落盘**，本文件守住新契约。
 *
 * 覆盖：
 *  ① 默认落盘：文件可读回，listChannels / getChannelInfo 三处一致
 *  ② persist:false 不落盘：文件不变，resetChannelModel 回到持久化值
 *  ③ upsertChannel 浅合并：只改 thinking 不再抹掉 model / userId
 *  ④ 落盘可往返：新 registry 实例 load 后读到落盘值
 *
 * ⚠️ 隔离：一律经 HYACINTH_MODEL_CHANNELS_PATH 指向临时文件，绝不触碰
 *    ~/.agent/model-channels.json —— 该文件曾被测试夹具值覆盖成真实事故
 *    （见 registry 源码 100-117 行注释）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelChannelRegistry, applyChannelThinking } from './model-channel-registry.js';
import { REASONING_EFFORTS } from './model-types.js';
import { ProviderManager } from './manager.js';
import { getProviderConfigLoader } from './config.js';

let tmpFile: string;
let prevEnv: string | undefined;

function newRegistry(): ModelChannelRegistry {
  // registry 工厂依赖 ProviderConfigLoader 单例（env key 解析），先初始化
  getProviderConfigLoader(process.cwd());
  const registry = new ModelChannelRegistry();
  registry.buildFromLegacy(undefined, undefined, 'deepseek');
  registry.initializeChannels();
  // 夹具通道：带 key（工厂对空 key 抛错，测试给假 key 走通构造）
  registry.upsertChannel('compression', {
    provider: 'deepseek',
    model: 'old-model',
    apiKey: 'test-key',
    userId: 'hyacinth-compressor',
    thinking: false,
  });
  return registry;
}

function readSaved(): { channels: Record<string, Record<string, unknown>> } {
  return JSON.parse(fs.readFileSync(tmpFile, 'utf-8'));
}

beforeEach(() => {
  prevEnv = process.env.HYACINTH_MODEL_CHANNELS_PATH;
  tmpFile = path.join(
    os.tmpdir(),
    `hyacinth-channels-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );
  process.env.HYACINTH_MODEL_CHANNELS_PATH = tmpFile;
});

afterEach(() => {
  if (prevEnv === undefined) delete process.env.HYACINTH_MODEL_CHANNELS_PATH;
  else process.env.HYACINTH_MODEL_CHANNELS_PATH = prevEnv;
  try {
    fs.rmSync(tmpFile, { force: true });
  } catch {
    /* 清理失败不影响断言 */
  }
});

describe('ModelChannelRegistry 持久化语义', () => {
  it('① setChannelModel 默认落盘：文件可读回，配置视角与实例视角一致', () => {
    const registry = newRegistry();

    registry.setChannelModel('compression', 'deepseek', 'new-model');

    expect(readSaved().channels.compression.model).toBe('new-model');
    expect(registry.listChannels().find((c) => c.name === 'compression')?.model).toBe('new-model');
    expect(registry.getChannelInfo('compression')?.model).toBe('new-model');
  });

  it('② persist:false 不落盘：文件不变，resetChannelModel 回到持久化值', () => {
    const registry = newRegistry();
    const before = fs.readFileSync(tmpFile, 'utf-8');

    registry.setChannelModel('compression', 'deepseek', 'temp-model', { persist: false });

    expect(fs.readFileSync(tmpFile, 'utf-8')).toBe(before);
    expect(registry.getChannelInfo('compression')?.model).toBe('temp-model');

    registry.resetChannelModel('compression');
    expect(registry.getChannelInfo('compression')?.model).toBe('old-model');
  });

  it('③ upsertChannel 浅合并：只改 thinking 不抹掉 model / userId', () => {
    const registry = newRegistry();

    registry.upsertChannel('compression', { thinking: true });

    const saved = readSaved().channels.compression;
    expect(saved.model).toBe('old-model');
    expect(saved.userId).toBe('hyacinth-compressor');
    expect(saved.thinking).toBe(true);
  });

  it('④ 落盘可往返：新 registry 实例 load 后读到落盘值', () => {
    const r1 = newRegistry();
    r1.setChannelModel('compression', 'deepseek', 'persisted-model');

    const r2 = new ModelChannelRegistry();
    r2.load(undefined, 'deepseek');

    expect(r2.listChannels().find((c) => c.name === 'compression')?.model).toBe('persisted-model');
  });

  it('⑤ setChannelModel 切换模型 ⇒ 旧 modelMeta 清空（防元数据错配）', () => {
    const registry = newRegistry();
    registry.upsertChannel('compression', {
      modelMeta: { contextWindow: 128000, maxOutputTokens: 4096, reasoning: true },
    });
    expect(readSaved().channels.compression.modelMeta).toBeTruthy();

    registry.setChannelModel('compression', 'deepseek', 'new-model');

    expect(readSaved().channels.compression.model).toBe('new-model');
    expect(readSaved().channels.compression.modelMeta).toBeUndefined();
  });

  it('⑥ upsertChannel 换模型且未传 modelMeta ⇒ 旧 modelMeta 清空', () => {
    const registry = newRegistry();
    registry.upsertChannel('compression', {
      modelMeta: { contextWindow: 128000, maxOutputTokens: 4096 },
    });

    registry.upsertChannel('compression', { model: 'new-model' });

    const saved = readSaved().channels.compression;
    expect(saved.model).toBe('new-model');
    expect(saved.modelMeta).toBeUndefined();
  });

  it('⑦ upsertChannel 换模型且传了新 modelMeta ⇒ 保留新值', () => {
    const registry = newRegistry();
    registry.upsertChannel('compression', {
      modelMeta: { contextWindow: 128000, maxOutputTokens: 4096 },
    });

    registry.upsertChannel('compression', {
      model: 'new-model',
      modelMeta: { contextWindow: 200000, maxOutputTokens: 8192 },
    });

    const saved = readSaved().channels.compression;
    expect(saved.model).toBe('new-model');
    expect(saved.modelMeta).toMatchObject({ contextWindow: 200000, maxOutputTokens: 8192 });
  });
});

/**
 * user-id 隔离的**三级生效值**（2026-10-02 补）。
 *
 * 旧实现是 `{ ...cfg, userId }`：调用方传空 ⇒ **抹掉**通道里配好的 id ⇒
 * 静默掉进 DEFAULT_USER_ID 全局池（与其它"忘配"的调用点互相挤占缓存）。
 * 现契约：**传入值 > 通道配置 > 按 role 派生** —— 任何一级都不退到全局池。
 */
describe('ModelChannelRegistry user-id 生效值', () => {
  it('通道未配 userId ⇒ 建实例时按通道名派生（不再落到全局池）', () => {
    const spy = vi.spyOn(ProviderManager, 'createProviderFromConfig');
    try {
      newRegistry(); // default 通道无 userId
      const derived = spy.mock.calls
        .map((c) => (c[0] as { userId?: string }).userId)
        .filter(Boolean);
      expect(derived).toContain('hyacinth-default');
    } finally {
      spy.mockRestore();
    }
  });

  it('scoped 传空 ⇒ 继承**该角色所属通道**配置的 userId（优先于派生）', () => {
    const registry = newRegistry();
    // 夹具里 buildFromLegacy 把 compression 角色指向 default（那通道没配 userId）
    // ⇒ 显式指回带 userId 的通道，才能测"通道值优先于派生"这一级。
    registry.setRoleMapping('compression', 'compression');
    const spy = vi.spyOn(ProviderManager, 'createProviderFromConfig');
    try {
      registry.createScopedProvider('compression', '');
      const last = spy.mock.calls.at(-1)?.[0] as { userId?: string };
      expect(last.userId).toBe('hyacinth-compressor');
    } finally {
      spy.mockRestore();
    }
  });

  it('scoped 传空 且 通道无值 ⇒ 按 role 派生（仍不退全局池）', () => {
    const spy = vi.spyOn(ProviderManager, 'createProviderFromConfig');
    try {
      const registry = newRegistry();
      registry.createScopedProvider('weird-role', '');
      const last = spy.mock.calls.at(-1)?.[0] as { userId?: string };
      expect(last.userId).toBe('hyacinth-weird-role');
    } finally {
      spy.mockRestore();
    }
  });

  it('scoped 显式传值优先于通道配置', () => {
    const registry = newRegistry();
    const spy = vi.spyOn(ProviderManager, 'createProviderFromConfig');
    try {
      registry.createScopedProvider('compression', 'hyacinth-compressor-sessA');
      const last = spy.mock.calls.at(-1)?.[0] as { userId?: string };
      expect(last.userId).toBe('hyacinth-compressor-sessA');
    } finally {
      spy.mockRestore();
    }
  });
});

/**
 * 通道创建失败记录（2026-10-03 新增）。
 *
 * 动机：创建失败此前**只写日志** ⇒ 界面无痕迹，"配置里写了厂商 A、实际跑的是
 * 厂商 B"可长期不被察觉（实测：commandcode 因 providers.json 加载时序问题全通道
 * 创建失败、静默回退 deepseek，症状离病因极远）。registry 现收集失败清单，
 * 由装配层（agent-assembly）转成 UI 一次性通知。
 */
describe('ModelChannelRegistry 通道创建失败记录', () => {
  // 本仓库测试环境**没有真实 API key**：不注 key 时连 deepseek 通道都会因
  // "API key is required" 创建失败，会让"成功路径"的断言失去前提。
  const FAKE_KEY = 'sk-test-fake-key';
  let prevKey: string | undefined;
  beforeEach(() => {
    prevKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = FAKE_KEY;
  });
  afterEach(() => {
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevKey;
  });

  it('provider 无法解析 ⇒ getChannelFailures 收录该通道（含错误消息）', () => {
    getProviderConfigLoader(process.cwd());
    const registry = new ModelChannelRegistry();
    registry.buildFromLegacy(undefined, undefined, 'nonexistent-provider-xyz');
    registry.initializeChannels();

    const failures = registry.getChannelFailures();
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.some((f) => f.channel === 'default')).toBe(true);
    expect(failures[0].error).toMatch(/Unknown provider type|nonexistent/i);
  });

  it('全部成功 ⇒ 返回空数组（调用方据此不发通知，不给正常路径加噪音）', () => {
    getProviderConfigLoader(process.cwd());
    const registry = new ModelChannelRegistry();
    registry.buildFromLegacy(undefined, undefined, 'deepseek');
    registry.initializeChannels();

    expect(registry.getChannelFailures()).toEqual([]);
  });

  it('重新 initializeChannels 会清空上一轮的失败记录', () => {
    getProviderConfigLoader(process.cwd());
    const registry = new ModelChannelRegistry();
    registry.buildFromLegacy(undefined, undefined, 'nonexistent-provider-xyz');
    registry.initializeChannels();
    expect(registry.getChannelFailures().length).toBeGreaterThan(0);

    registry.buildFromLegacy(undefined, undefined, 'deepseek');
    registry.initializeChannels();
    expect(registry.getChannelFailures()).toEqual([]);
  });
});

/**
 * applyChannelThinking —— 通道 thinking 配置 → provider.setThinking 的翻译。
 *
 * 2026-10-26 契约变更（孑遗定：档位应是 5 档）：
 *   · 档位集合收敛为 REASONING_EFFORTS 的 5 档（minimal|low|medium|high|max）
 *   · 移除 '4k'|'8k'|'16k'|'32k'（Anthropic 专用 token 预算）——
 *     对 OpenAI 兼容 provider 会被当成 reasoning_effort: 4000（数字）发出 ⇒ 上游 400
 */
describe('applyChannelThinking 档位翻译', () => {
  type Call = [boolean, string | number | undefined];
  function makeSpy(): { provider: { setThinking: (e: boolean, f?: string | number) => void }; calls: Call[] } {
    const calls: Call[] = [];
    return {
      provider: { setThinking: (enabled: boolean, effort?: string | number) => { calls.push([enabled, effort]); } },
      calls,
    };
  }

  it('off / false ⇒ 关闭，且不传强度', () => {
    for (const v of [false, 'off'] as const) {
      const { provider, calls } = makeSpy();
      applyChannelThinking(provider, v);
      expect(calls).toEqual([[false, undefined]]);
    }
  });

  it('on / true ⇒ 开启，不传强度（用 provider 默认）', () => {
    for (const v of [true, 'on'] as const) {
      const { provider, calls } = makeSpy();
      applyChannelThinking(provider, v);
      expect(calls).toEqual([[true, undefined]]);
    }
  });

  it('5 档强度全部透传，一个都不丢', () => {
    for (const level of REASONING_EFFORTS) {
      const { provider, calls } = makeSpy();
      applyChannelThinking(provider, level);
      expect(calls).toEqual([[true, level]]);
    }
  });

  it('REASONING_EFFORTS 恰好是那 5 档（防止有人偷偷增删）', () => {
    expect([...REASONING_EFFORTS]).toEqual(['minimal', 'low', 'medium', 'high', 'max']);
  });

  it("旧档位 '4k'/'8k'/'16k'/'32k' 不再被当成 Anthropic 预算 ⇒ 只开、第二参必须 undefined", () => {
    // 关键回归：绝不能再出现 setThinking(true, 4000) —— 那会让上游 400
    for (const legacy of ['4k', '8k', '16k', '32k']) {
      const { provider, calls } = makeSpy();
      applyChannelThinking(provider, legacy);
      expect(calls).toEqual([[true, undefined]]);
    }
  });

  it('未配置（undefined）⇒ 完全不动 provider（保留其自身默认）', () => {
    const { provider, calls } = makeSpy();
    applyChannelThinking(provider, undefined);
    expect(calls).toEqual([]);
  });

  it('provider 没有 setThinking ⇒ 静默跳过，不抛错', () => {
    expect(() => applyChannelThinking({}, 'high')).not.toThrow();
  });
});

/**
 * scoped provider 缓存（2026-12-05）。
 *
 * 修复前：`createScopedProvider` 每次调用都新建底层 provider + 包一层新的
 * `ResilientProvider` ⇒ 熔断器每次从 closed 起步，连续失败永远攒不到阈值
 * （形同不存在），且压缩/旁路高频调用每次付一次 SDK client + TLS 成本。
 */
describe('scoped provider 缓存（熔断器不再空转）', () => {
  // 测试环境没有真实 key：用 spy 让底层构造返回假 provider，
  // 否则 createScopedProvider 直接 return null，根本走不到缓存写入分支。
  const fakeProvider = {
    getProviderType: () => 'deepseek',
    getModel: () => 'mock-model',
    getModelMeta: () => undefined,
    getCapabilities: () => ({ thinking: false, vision: false, toolCalling: true, streaming: true }),
    setThinking: () => {},
  } as never;

  let spy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    spy = vi.spyOn(ProviderManager, 'createProviderFromConfig').mockReturnValue(fakeProvider);
  });
  afterEach(() => {
    spy.mockRestore();
  });

  /**
   * 夹具里 buildFromLegacy 把 compression 指向 default ⇒ 必须指回自身：
   * `channelName === DEFAULT_CHANNEL` 时 createScopedProvider 返回**裸实例**
   * （不包 ResilientProvider），而 spy 每次返回同一个 fakeProvider ⇒
   * a===b 恒成立，缓存有没有生效都测不出来（假绿）。
   */
  function newScopedRegistry(): ModelChannelRegistry {
    const registry = newRegistry();
    registry.setRoleMapping('compression', 'compression');
    return registry;
  }

  it('同一 role + userId 复用同一实例（熔断状态可跨调用累积）', () => {
    const registry = newScopedRegistry();
    const a = registry.createScopedProvider('compression', 'u1');
    const b = registry.createScopedProvider('compression', 'u1');
    expect(a).not.toBeNull();
    expect(a).toBe(b);
  });

  it('不同 userId 得到不同实例（DeepSeek KVCache 隔离语义不变）', () => {
    const registry = newScopedRegistry();
    const a = registry.createScopedProvider('compression', 'u1');
    const b = registry.createScopedProvider('compression', 'u2');
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a).not.toBe(b);
  });

  it('通道配置变更后缓存失效（返回新实例）', () => {
    const registry = newScopedRegistry();
    const a = registry.createScopedProvider('compression', 'u1');
    // setChannelModel 默认 persist ⇒ 替换 config.channels[name] 对象 ⇒ 引用比较失效
    registry.setChannelModel('compression', 'deepseek', 'new-model');
    const b = registry.createScopedProvider('compression', 'u1');
    expect(b).not.toBe(a);
  });

  it('resetChannelModel 显式清缓存（该方法不替换 config 对象）', () => {
    const registry = newScopedRegistry();
    const a = registry.createScopedProvider('compression', 'u1');
    registry.resetChannelModel('compression');
    const b = registry.createScopedProvider('compression', 'u1');
    expect(b).not.toBe(a);
  });
});
