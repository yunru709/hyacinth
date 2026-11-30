/**
 * 模型配置解析（2026-11-30）—— 统一优先级链。
 *
 * 优先级（高 → 低）：
 *   L1 运行时发现（`ChannelConfig.modelMeta`，来自 `model.discover` 的 `/models`）
 *   L2 手写目录（`providers.json` 的 models，按 id 覆盖内置）
 *   L3 代码内置目录（`MODEL_CATALOG`，`model-types.ts`）
 *   L4 代码默认值（消费点各自回落，如 `?.maxOutputTokens ?? 8192`）
 *
 * 本模块只做 **L1 覆盖 L2/L3** 的合并；L4 留在消费点（不在这里猜默认值）。
 *
 * 为什么需要：`getModelInfo()` 是全局目录查询，不知道通道上下文 ⇒
 * discover 拿到的运行时数据（上下文/能力/价格）无处生效。统一入口后，
 * 14 个消费点只需把 `getModelInfo` 换成 `resolveModelInfo` 并传通道的 modelMeta。
 */
import {
  modelCatalog,
  type ModelInfo,
  type ModelCapabilities,
  type ModelCost,
} from './catalog.js';
import type { ProviderType } from '../types.js';

/**
 * 运行时发现的模型元数据（`ChannelConfig.modelMeta` / `DiscoveredModel` 的子集）。
 *
 * 字段全部可选：厂商给多少就覆盖多少，没给的保留目录值。
 */
export interface ModelMetaOverride {
  contextWindow?: number;
  maxOutputTokens?: number;
  input?: string[];
  reasoning?: boolean;
  thinkingLevels?: string[];
  tools?: boolean;
  structuredOutput?: boolean;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}

const INPUT_TYPES = new Set(['text', 'image', 'document']);

/** 合并能力标记：override 优先，没给的保留目录值 */
function mergeCapabilities(
  base: ModelCapabilities | undefined,
  override: ModelMetaOverride,
): ModelCapabilities {
  const rawInput = override.input ?? base?.inputTypes ?? ['text'];
  const inputTypes = rawInput.filter(
    (x): x is 'text' | 'image' | 'document' => INPUT_TYPES.has(x),
  );
  return {
    streaming: base?.streaming ?? true,
    toolCalling: override.tools ?? base?.toolCalling ?? false,
    thinking: override.reasoning ?? base?.thinking ?? false,
    vision: override.input ? override.input.includes('image') : (base?.vision ?? false),
    inputTypes: inputTypes.length ? inputTypes : ['text'],
  };
}

/** 合并价格：override 有的字段覆盖，没给的保留目录值 */
function mergeCost(
  base: ModelCost | undefined,
  override: ModelMetaOverride['cost'],
): ModelCost | undefined {
  if (!override) return base;
  if (base) return { ...base, ...override } as ModelCost;
  // base 不存在：必须凑齐 input+output 才能构成完整 ModelCost（其余字段可选）
  if (override.input === undefined || override.output === undefined) return undefined;
  return {
    input: override.input,
    output: override.output,
    ...(override.cacheRead !== undefined ? { cacheRead: override.cacheRead } : {}),
    ...(override.cacheWrite !== undefined ? { cacheWrite: override.cacheWrite } : {}),
  };
}

/**
 * 解析模型配置：以目录（L2+L3）为底，运行时发现（L1）逐字段覆盖。
 *
 * @returns `undefined` = 目录查不到且 override 没有足够信息 ⇒ 消费点回落 L4。
 */
export function resolveModelInfo(
  providerType: string,
  modelId: string,
  override?: ModelMetaOverride,
): ModelInfo | undefined {
  const base = modelCatalog.lookup(providerType as ProviderType, modelId);
  if (!override) return base;

  if (!base) {
    // 目录查不到：用 override 构造最小 ModelInfo。
    // 上下文/输出都拿不到时返回 undefined（不猜，让消费点走 L4）。
    if (override.contextWindow === undefined && override.maxOutputTokens === undefined) {
      return undefined;
    }
    return {
      id: modelId,
      name: modelId,
      provider: providerType as ProviderType,
      contextWindow: override.contextWindow ?? 0,
      maxOutputTokens: override.maxOutputTokens ?? 0,
      capabilities: mergeCapabilities(undefined, override),
      cost: mergeCost(undefined, override.cost),
      status: 'available',
      reasoning: override.reasoning,
      thinkingLevels: override.thinkingLevels,
    };
  }

  return {
    ...base,
    contextWindow: override.contextWindow ?? base.contextWindow,
    maxOutputTokens: override.maxOutputTokens ?? base.maxOutputTokens,
    capabilities: mergeCapabilities(base.capabilities, override),
    cost: mergeCost(base.cost, override.cost),
    reasoning: override.reasoning ?? base.reasoning,
    thinkingLevels: override.thinkingLevels ?? base.thinkingLevels,
  };
}
