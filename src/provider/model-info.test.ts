/**
 * 模型配置优先级链测试（2026-11-30）。
 *
 * 锁死语义：
 *   L1 运行时发现（override）> L2/L3 目录 > L4 消费点默认。
 *   没有 override 时行为必须与旧 `getModelInfo` 逐字一致（向后兼容）。
 */
import { describe, it, expect } from 'vitest';
import { modelCatalog, type ModelInfo } from './catalog.js';
import { resolveModelInfo } from './model-info.js';

function registerTestModel(over: Partial<ModelInfo> = {}): ModelInfo {
  const m: ModelInfo = {
    id: '__test_model_info_1',
    name: 'Test Model',
    provider: 'openai',
    contextWindow: 100000,
    maxOutputTokens: 4096,
    capabilities: {
      streaming: true,
      toolCalling: false,
      thinking: false,
      vision: false,
      inputTypes: ['text'],
    },
    status: 'available',
    ...over,
  };
  modelCatalog.register(m);
  return m;
}

describe('resolveModelInfo：优先级链', () => {
  it('无 override ⇒ 返回目录值（L2/L3）', () => {
    registerTestModel();
    const info = resolveModelInfo('openai', '__test_model_info_1');
    expect(info?.contextWindow).toBe(100000);
    expect(info?.maxOutputTokens).toBe(4096);
  });

  it('override 覆盖上下文/输出（L1 > L2/L3）', () => {
    registerTestModel();
    const info = resolveModelInfo('openai', '__test_model_info_1', {
      contextWindow: 200000,
      maxOutputTokens: 8192,
    });
    expect(info?.contextWindow).toBe(200000);
    expect(info?.maxOutputTokens).toBe(8192);
  });

  it('override 映射能力：reasoning→thinking / tools→toolCalling / input→vision', () => {
    registerTestModel();
    const info = resolveModelInfo('openai', '__test_model_info_1', {
      reasoning: true,
      tools: true,
      input: ['text', 'image'],
    });
    expect(info?.capabilities.thinking).toBe(true);
    expect(info?.capabilities.toolCalling).toBe(true);
    expect(info?.capabilities.vision).toBe(true);
    expect(info?.capabilities.inputTypes).toEqual(['text', 'image']);
    expect(info?.reasoning).toBe(true);
  });

  it('override 部分字段：没给的保留目录值', () => {
    registerTestModel();
    const info = resolveModelInfo('openai', '__test_model_info_1', { maxOutputTokens: 9999 });
    expect(info?.contextWindow).toBe(100000); // 保留
    expect(info?.maxOutputTokens).toBe(9999); // 覆盖
  });

  it('目录查不到 + override 足够 ⇒ 构造最小 ModelInfo', () => {
    const info = resolveModelInfo('compatible', 'unknown-model', {
      contextWindow: 50000,
      maxOutputTokens: 2048,
      reasoning: true,
    });
    expect(info?.contextWindow).toBe(50000);
    expect(info?.maxOutputTokens).toBe(2048);
    expect(info?.capabilities.thinking).toBe(true);
  });

  it('目录查不到 + override 无关键字段 ⇒ undefined（消费点回落 L4）', () => {
    expect(resolveModelInfo('compatible', 'unknown-model', { tools: true })).toBeUndefined();
    expect(resolveModelInfo('compatible', 'unknown-model')).toBeUndefined();
  });

  it('cost 合并：override 部分字段覆盖', () => {
    registerTestModel({ cost: { input: 1, output: 2 } });
    const info = resolveModelInfo('openai', '__test_model_info_1', { cost: { input: 3 } });
    expect(info?.cost).toEqual({ input: 3, output: 2 });
  });
});
