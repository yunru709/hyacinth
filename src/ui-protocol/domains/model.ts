// ============================================================
// UI 契约层 — 模型域（model.*）
// ============================================================
// 覆盖 UI 对模型/提供商/通道的全部操作：
//   model.getActive         获取当前启用通道（provider/model/能力/思考模式）
//   model.listProviders     列出所有提供商（含当前活跃标记）
//   model.switch            切换主通道 provider + model
//   model.setThinking       开关思考/推理模式
//   model.listChannels      列出所有模型通道
//   model.upsertChannel     添加/更新通道
//   model.removeChannel     删除通道（main 除外）
//   model.setChannelModel   设置通道的 provider/model
//   model.resetChannelModel 重置通道为持久化配置
//   model.listRoles         列出角色→通道映射
//   model.getChannelInfo    查询单个通道详情
//
// channel/* 的协议写路径统一收敛到本域（WebUI 与 TUI 共用同一套
// model.*Channel 方法），配合 MODEL_CHANGE 事件广播实现跨 UI 同步。
//
// 依赖两个结构化接口（真实 ModelChannelRegistry / ProviderManager
// 天然兼容），保证协议层可独立测试、可替换实现。
// ============================================================

import type { DomainHandler } from '../server.js';
import { UI_EVENT } from '../../events.js';
import type { ModelChannel, ProviderSummary, LocalModelEntry } from '../types.js';
import type { LoopLike } from './state.js';
import { modelCatalog } from '../../provider/catalog.js';
import {
  discoverModels as defaultDiscoverModels,
  normalizeBaseUrl,
  protocolOf,
} from '../../provider/discover.js';
import type { DiscoveredModel } from '../../provider/discover.js';
import { resolveModelInfo, type ModelMetaOverride } from '../../provider/model-info.js';

// ────────────────────────────────────────────────────────────
// 结构化接口（真实类兼容）
// ────────────────────────────────────────────────────────────

/** 通道配置（对应 ModelChannelRegistry 的 ChannelConfig） */
export interface ChannelConfigLike {
  provider?: string;
  model?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  description?: string;
  /** 模型元数据（来自 model.discover；仅展示/参考，不参与 provider 构造） */
  modelMeta?: {
    contextWindow?: number;
    maxOutputTokens?: number;
    input?: string[];
    reasoning?: boolean;
    thinkingLevels?: string[];
    tools?: boolean;
    structuredOutput?: boolean;
    cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  };
}

/** 通道详情（对应 getChannelInfo 返回） */
export interface ChannelInfoLike {
  name: string;
  provider: string;
  model: string;
  description?: string;
  roles: string[];
  isMain: boolean;
  providerType: string;
}

/** 最小 Provider 视图（getProviderType/getModel/getCapabilities/setThinking） */
export interface ProviderView {
  getProviderType(): string;
  getModel(): string;
  getCapabilities?(): { isLocal?: boolean; maxContextTokens?: number } | undefined;
  /** 设置思考/推理模式（真实 Provider 级，TUI 同源） */
  setThinking?(enabled: boolean, effort?: string | number): void;
  /** 运行时发现的模型元数据（L1；来自 model.discover 的 /models） */
  getModelMeta?(): ModelMetaOverride | undefined;
}

/** ModelChannelRegistry 结构化接口 */
export interface ModelRegistryLike {
  listChannels(): Array<ChannelConfigLike & { name: string }>;
  upsertChannel(name: string, config: ChannelConfigLike): void;
  removeChannel(name: string): void;
  setChannelModel(name: string, provider: string, model?: string, opts?: { persist?: boolean }): void;
  resetChannelModel(name: string): void;
  getChannelInfo(name: string): ChannelInfoLike | null;
  getMainProvider(): ProviderView | null;
  getProviderType(): string;
  getModel(): string;
  getCapabilities?(): ProviderView['getCapabilities'] extends (...a: never[]) => infer R ? R : undefined;
  setThinking?(enabled: boolean, effort?: string | number): void;
  /** 列出角色→通道映射（channel/list 用；真实 ModelChannelRegistry 有） */
  listRoles?(): Record<string, string>;
  /** 设置角色→通道映射（channel/role 用；真实 ModelChannelRegistry 有） */
  setRoleMapping?(role: string, channelName: string): void;
}

/** ProviderManager 结构化接口 */
export interface ProviderManagerLike {
  switchProvider(config: {
    type: string;
    apiKey?: string;
    model?: string;
    baseUrl?: string;
    userId?: string;
  }): void;
}

/** 提供商元数据（对应 ProviderConfigLoader 的 ProviderMeta） */
export interface ProviderMetaLike {
  id: string;
  name: string;
  baseUrl?: string;
  defaultModel?: string;
  envKey?: string;
}

// ────────────────────────────────────────────────────────────
// 模型域选项
// ────────────────────────────────────────────────────────────

export interface ModelDomainOptions {
  /** 模型通道注册表（真实 ModelChannelRegistry） */
  registry: ModelRegistryLike;
  /** 主 Provider 管理器（真实 ProviderManager） */
  manager: ProviderManagerLike;
  /** 提供商元数据列表提供者（listProviders 数据源）。可选，缺省返回 []。 */
  listProvidersMeta?: () => ProviderMetaLike[];
  /** 本地模型列表提供者（listLocalModels 数据源；对应 LocalModelModule.list）。可选，缺省返回 []。 */
  listLocalModels?: () => LocalModelEntry[];
  /** 事件推送（绑定到 server.broadcast）。可选。 */
  emit?: (type: string, payload?: unknown) => void;
  /** 动态获取 AgentLoop（model.switch 委托 loop.switchProvider 用，因 loop 在 initialize 后才就绪）。可选。 */
  getLoop?: () => LoopLike | null;
  /** 动态获取当前活跃 Provider（model.setThinking 委托 provider.setThinking 用）。可选。 */
  getActiveProvider?: () => ProviderView | null;
  /** 本地模型配置写回调（model.setLocalConfig 用；对应 LocalModelModule / configCenter 持久化）。可选。 */
  configureLocalModel?: (config: { ollamaUrl?: string }) => void;
  /** 本地模型写操作（model.local* 用；对应 LocalModelModule 的 start/stop/switch/register/unregister/scan）。可选。 */
  localModelOps?: LocalModelOpsLike;
  /**
   * 把 provider 的 API Key 落进 `~/.agent/.env`（对应 ConfigManager.saveApiKey）。
   *
   * 为什么需要：密钥历史上存在**两个**落点 ——
   *   · TUI 侧：`ConfigManager.saveApiKey()` → `~/.agent/.env`（envKey=值）
   *   · WebUI 侧：`model.upsertChannel({apiKey})` → `model-channels.json` 的 channel.apiKey
   * 两边互不可见，于是"在 TUI 配好了，WebUI 显示未配置"（反之亦然）。
   * 协议层不直接依赖 setup/config（分层：ui-protocol 可独立测试），故用回调注入。
   * 可选：缺省时只写 channel（保持旧行为）。
   */
  persistApiKey?: (provider: string, apiKey: string) => void | Promise<void>;
  /**
   * 配置中心（唯一真相源的写入端）。
   *
   * model.switch 是 provider 选择**唯一**的写入口：应用运行时后，由它把
   * provider.active / provider.<name>.model / provider.routeMode 落盘。
   * UI 不得再自行 setConfig——两端各写一份正是历史上「运行时与配置静默分叉」的根源。
   * 可选：registry-only 假 manager / 测试 mock 可不传（此时跳过持久化）。
   */
  configCenter?: ConfigWriterLike;
  /**
   * 模型发现（2026-11-30）：按 API 类型 + Base URL + Key 拉取厂商模型列表。
   * 可选注入（便于协议层单测）；缺省用 provider/discover 实现。
   */
  discoverModels?: (opts: {
    providerType: string;
    baseUrl: string;
    apiKey: string;
    headers?: Record<string, string>;
  }) => Promise<{ models: DiscoveredModel[]; baseUrl: string }>;
}

/** RuntimeConfigCenter 的结构化最小接口（避免协议层耦合运行时实现） */
export interface ConfigWriterLike {
  get(path: string): unknown;
  set(path: string, value: unknown): void;
  /** 落盘。缺省（registry-only mock / 只读注入）时仅更新内存运行时。 */
  save?(): Promise<void>;
}

/** 本地模型写操作接口（宽松类型，对应 LocalModelModule 写方法；协议层缺省 mock 可不实现） */
export interface LocalModelOpsLike {
  start?(name: string): Promise<{ name: string; state: string; port?: number; host?: string } | null>;
  stop?(name: string): Promise<void>;
  switch?(name: string): Promise<{ name: string; state: string; port?: number; host?: string } | null>;
  register?(options: Record<string, unknown>): unknown;
  unregister?(name: string): boolean;
  scanUnregistered?(): Promise<Array<{ name: string; modelFile: string; backend?: string }>>;
}

// ────────────────────────────────────────────────────────────
// 模型域工厂
// ────────────────────────────────────────────────────────────

export function createModelDomain(options: ModelDomainOptions): DomainHandler {
  const { registry, manager, listProvidersMeta = () => [], listLocalModels = () => [], emit, getLoop, getActiveProvider, configureLocalModel, localModelOps, configCenter, persistApiKey } = options;

  /** 当前活跃 provider 类型 + 模型 */
  const currentActive = (): { provider: string; model: string } => ({
    provider: registry.getProviderType(),
    model: registry.getModel(),
  });

  return {
    // ── model.getActive ────────────────────────────────────
    getActive: () => {
      const main = registry.getMainProvider();
      const caps = main?.getCapabilities?.();
      const { provider, model } = currentActive();
      // L1 优先：当前通道的 modelMeta（discover 拿到的 thinkingLevels 等）
      const info = resolveModelInfo(provider, model, main?.getModelMeta?.());
      return {
        provider,
        model,
        providerLabel: provider,
        isLocal: caps?.isLocal ?? false,
        maxContextTokens: caps?.maxContextTokens,
        thinkingLevels: info?.thinkingLevels,
      };
    },

    // ── model.sources ──────────────────────────────────────
    // 各角色模型来源（assessment/planning/compression → main|local），
    // 对应 TUI /models 展示 loop.getModelSources()。
    sources: (): { sources: Record<string, 'main' | 'local'> | null } => {
      const loop = getLoop?.();
      if (!loop || typeof loop.getModelSources !== 'function') {
        return { sources: null };
      }
      return { sources: loop.getModelSources() ?? null };
    },

    // ── model.listProviders ────────────────────────────────
    listProviders: (): { providers: ProviderSummary[] } => {
      const { provider } = currentActive();
      const metas = listProvidersMeta();
      // 密钥有两个落点（见 ModelDomainOptions.persistApiKey 的说明）：环境变量（TUI 的
      // ~/.agent/.env）与 channel 配置自身的 apiKey（WebUI 旧写入路径、以及"临时通道"）。
      // 只查前者会让 WebUI 里配过密钥的厂商一直显示"未配置密钥"——明明能跑。
      const channelKeyed = new Set<string>();
      try {
        for (const c of registry.listChannels()) {
          if (typeof c.apiKey === 'string' && c.apiKey.trim() && c.provider) channelKeyed.add(c.provider);
        }
      } catch { /* registry 未就绪：只按环境变量判定 */ }
      const providers: ProviderSummary[] = metas.map((m) => {
        const isLocal = m.id === 'local' || m.id === 'ollama';
        // 密钥是否配置：本地 provider 无 envKey 视为已就绪；在线 provider 看
        // 「channel 里存了 apiKey」或「envKey 对应的环境变量非空」任一成立。
        const configured = channelKeyed.has(m.id) || !m.envKey || !!process.env[m.envKey];
        // 就绪状态（协议层派生，前端只做映射展示）：
        // active=当前启用 > local=本地 > configured=已配密钥 > unconfigured=未配密钥
        const status = m.id === provider
          ? 'active'
          : isLocal
            ? 'local'
            : configured
              ? 'configured'
              : 'unconfigured';
        return {
          type: m.id,
          label: m.name,
          model: m.defaultModel ?? '',
          active: m.id === provider,
          isLocal,
          configured,
          status,
        };
      });
      // 确保当前活跃提供商总在列表中（即使元数据缺失）
      if (!providers.some((p) => p.type === provider)) {
        providers.push({
          type: provider,
          label: provider,
          model: registry.getModel(),
          active: true,
          configured: true,
          status: 'active',
        });
      }
      return { providers };
    },

    // ── model.listModels ───────────────────────────────────
    /**
     * 模型目录（供 UI 的模型选择器用）。
     *
     * 与 listProviders 的分工：那个列的是**厂商**（含密钥是否配置），这个列的是
     * **具体模型**（上下文窗口 / 是否支持思考 / 默认思考档位）。选择器要平铺
     * "厂商 + 模型"两级信息，只有厂商列表撑不起来。
     *
     * 只返回可用与预览态（deprecated/disabled 选了也没意义），按厂商名 + 模型名排序，
     * 保证每次打开菜单顺序稳定（目录本身是 Map，插入顺序受 providers.json 影响）。
     */
    listModels: () => {
      // L1 优先：通道 modelMeta（discover 拿到的运行时数据）覆盖目录值
      const channelMeta = new Map<string, ModelMetaOverride>();
      try {
        for (const c of registry.listChannels()) {
          if (c.provider && c.model && c.modelMeta) {
            channelMeta.set(`${c.provider}:${c.model}`, c.modelMeta);
          }
        }
      } catch {
        /* registry 未就绪：只用目录 */
      }
      const models = modelCatalog.getAvailable()
        .map((m) => {
          const override = channelMeta.get(`${m.provider}:${m.id}`);
          const resolved = override ? (resolveModelInfo(String(m.provider), m.id, override) ?? m) : m;
          return {
            provider: String(m.provider),
            id: m.id,
            name: m.name,
            contextWindow: resolved.contextWindow,
            maxOutputTokens: resolved.maxOutputTokens,
            reasoning: !!(resolved.capabilities && resolved.capabilities.thinking),
            reasoningEffort: m.reasoningEffort,
            thinkingLevels: resolved.thinkingLevels,
            status: m.status,
            cost: resolved.cost
              ? { input: resolved.cost.input, output: resolved.cost.output, cacheRead: resolved.cost.cacheRead }
              : undefined,
          };
        })
        .sort((a, b) => (a.provider + a.name).localeCompare(b.provider + b.name));
      return { models };
    },

    // ── model.discover ─────────────────────────────────────
    /**
     * 拉取厂商模型列表（2026-11-30）。
     * 参数：{ provider, baseUrl, apiKey?, headers? }
     * 返回：{ models, baseUrl }（baseUrl 为规范化后的值，前端回填）
     *
     * 「该服务不支持 /models」→ 错误消息带 `unsupported`（provider/discover 的
     * discoveryError 标记），前端据此引导手动添加模型，而不是把「不支持」当「鉴权失败」。
     */
    async discover(params: unknown): Promise<{ models: DiscoveredModel[]; baseUrl: string }> {
      const { provider, baseUrl, apiKey, headers } = (params ?? {}) as {
        provider?: string;
        baseUrl?: string;
        apiKey?: string;
        headers?: Record<string, string>;
      };
      if (!provider) throw new Error('model.discover requires "provider"');
      if (!baseUrl) throw new Error('model.discover requires "baseUrl"');
      const key = apiKey?.trim() ?? '';
      if (options.discoverModels) {
        return options.discoverModels({ providerType: provider, baseUrl, apiKey: key, headers });
      }
      const protocol = protocolOf(provider);
      const normalized = normalizeBaseUrl(baseUrl, protocol);
      const models = await defaultDiscoverModels({
        providerType: provider,
        baseUrl,
        apiKey: key,
        headers,
      });
      return { models, baseUrl: normalized };
    },

    // ── model.switch ───────────────────────────────────────
    async switch(params: unknown): Promise<unknown> {
      const { provider, model, apiKey, baseUrl } = (params ?? {}) as {
        provider: string;
        model?: string;
        apiKey?: string;
        baseUrl?: string;
      };
      if (!provider) throw new Error('model.switch requires "provider"');

      // 真实来源优先：委托 loop.switchProvider（与 TUI 同源，含本地模型
      // 检测/自动拉起/上下文裁剪/路由持久化）。loop 在 initialize 后才就绪，
      // 通过 getLoop 动态获取。
      const loop = getLoop?.();
      if (loop?.switchProvider) {
        await loop.switchProvider(provider, model);
      } else {
        // fallback：manager.switchProvider（registry-only 假 manager 或测试 mock）
        manager.switchProvider({ type: provider, model, apiKey, baseUrl });
      }

      // 同步更新主对话专属通道 chat（保持 registry 与 loop/manager 一致）。
      // ⚠️ 2026-10-02 起此调用**默认落盘** ⇒ 切主对话会同时把 chat 通道写进
      // model-channels.json，与下面的 provider.active 持久化保持一致
      //（此前只改内存 ⇒ 文件里 chat 长期停留在旧厂商，重启即分叉）。
      try {
        registry.setChannelModel('chat', provider, model);
      } catch {
        // registry 同步失败不阻断切换（loop/manager 已生效）
      }

      // ── 持久化到唯一真相源（协议层是 provider 选择唯一的写入口）──────────
      // UI 不再自行 setConfig：历史上 TUI 先写盘、再发 model.switch，两条写路径
      // 并发触发 config watch 的隐式切换，导致「切换丢失 / 状态栏停留旧模型」。
      // routeMode 置 manual —— 用户显式选择了模型，就不该被 route() 的自动路由抢回去。
      if (configCenter) {
        try {
          if (model) configCenter.set(`provider.${provider}.model`, model);
          // provider.active 已退役（2026-10-02）：主对话真源＝ chat 通道（上一段的
          // registry.setChannelModel('chat', …) 已落盘），不再写这个"意图值"字段 ——
          // 它会被多方覆盖、常停在不可服务的值上，只会诱发下游的"忽略 + 告警"补丁。
          configCenter.set('provider.routeMode', 'manual');
          await configCenter.save?.();
        } catch (err) {
          // 持久化失败不回滚已生效的运行时切换，但必须如实上报（否则重启后悄悄回退）
          emit?.(UI_EVENT.MODEL_CHANGE, {
            action: 'persistFailed',
            provider,
            model,
            message: (err as Error).message,
          });
        }
      }

      emit?.(UI_EVENT.MODEL_CHANGE, { action: 'switch', provider, model });
      // 返回**生效值**而非请求值：UI 直接渲染这份快照，无需再发一次 state.get 自行比对
      // （旧实现「切完自己读回来比对」是 Switch incomplete 误报的来源）。
      const eff = currentActive();
      return { ok: true, provider: eff.provider, model: eff.model, requested: { provider, model } };
    },

    // ── model.setThinking ──────────────────────────────────
    setThinking(params: unknown): { ok: true; enabled: boolean; effort?: string | number } {
      const { enabled, effort } = (params ?? {}) as { enabled: boolean; effort?: string | number };
      if (typeof enabled !== 'boolean') throw new Error('model.setThinking requires "enabled"');

      // 真实来源优先：委托活跃 Provider 的 setThinking（Provider 级，与 TUI 同源）
      const active = getActiveProvider?.();
      if (active?.setThinking) {
        active.setThinking(enabled, effort);
      } else if (registry.setThinking) {
        // fallback：registry 级 setThinking（测试 mock）
        registry.setThinking(enabled, effort);
      }

      emit?.(UI_EVENT.MODEL_CHANGE, { action: 'setThinking', enabled, effort });
      return { ok: true, enabled, effort };
    },

    // ── model.listChannels ─────────────────────────────────
    listChannels: (): { channels: ModelChannel[] } => {
      const channels: ModelChannel[] = registry.listChannels().map((c) => ({
        name: c.name,
        provider: c.provider,
        model: c.model,
        apiKeyEnv: c.apiKeyEnv,
        baseUrl: c.baseUrl,
        description: c.description,
        modelMeta: c.modelMeta,
      }));
      return { channels };
    },

    // ── model.upsertChannel ────────────────────────────────
    async upsertChannel(params: unknown): Promise<unknown> {
      const { name, ...config } = (params ?? {}) as { name: string } & ChannelConfigLike;
      if (!name) throw new Error('model.upsertChannel requires "name"');
      registry.upsertChannel(name, config);
      // 密钥同时落一份到 ~/.agent/.env（与 TUI 的 ConfigManager.saveApiKey 同一落点）。
      // 只写 channel 的话，TUI / 环境变量读取方都看不到这把 key —— 两套 UI 的
      // "已配置"状态会长期打架（用户在 TUI 配好了，WebUI 说没配，反之亦然）。
      if (config.apiKey && config.provider) {
        try {
          await persistApiKey?.(config.provider, config.apiKey);
        } catch { /* 写 .env 失败不影响通道本身：channel 里已存了 apiKey，实例化照常可用 */ }
      }
      emit?.(UI_EVENT.MODEL_CHANGE, { action: 'upsertChannel', name });
      return { ok: true, name };
    },

    // ── model.removeChannel ────────────────────────────────
    async removeChannel(params: unknown): Promise<unknown> {
      const { name } = (params ?? {}) as { name: string };
      if (!name) throw new Error('model.removeChannel requires "name"');
      if (name === 'main') throw new Error('cannot remove main channel');
      registry.removeChannel(name);
      emit?.(UI_EVENT.MODEL_CHANGE, { action: 'removeChannel', name });
      return { ok: true, name };
    },

    // ── model.setChannelModel ──────────────────────────────
    // persist 默认 true（落盘）。协议层是 UI 唯一的写入口，故"记不住"类问题
    // 在此收敛：TUI /channel/<名>/model、WebUI 改模型按钮均默认持久化 ✓
    async setChannelModel(params: unknown): Promise<unknown> {
      const { name, provider, model, persist } = (params ?? {}) as {
        name: string;
        provider: string;
        model?: string;
        persist?: boolean;
      };
      if (!name || !provider) {
        throw new Error('model.setChannelModel requires "name" and "provider"');
      }
      registry.setChannelModel(name, provider, model, { persist: persist !== false });
      emit?.(UI_EVENT.MODEL_CHANGE, { action: 'setChannelModel', name, provider, model, persist: persist !== false });
      return { ok: true, name, provider, model, persist: persist !== false };
    },

    // ── model.resetChannelModel ────────────────────────────
    async resetChannelModel(params: unknown): Promise<unknown> {
      const { name } = (params ?? {}) as { name: string };
      if (!name) throw new Error('model.resetChannelModel requires "name"');
      registry.resetChannelModel(name);
      emit?.(UI_EVENT.MODEL_CHANGE, { action: 'resetChannelModel', name });
      return { ok: true, name };
    },

    // ── model.listRoles ────────────────────────────────────
    listRoles: (): { roles: Record<string, string> } => {
      return { roles: registry.listRoles?.() ?? {} };
    },

    // ── model.getChannelInfo ───────────────────────────────
    getChannelInfo: (params: unknown): { info: ChannelInfoLike | null } => {
      const { name } = (params ?? {}) as { name: string };
      if (!name) throw new Error('model.getChannelInfo requires "name"');
      return { info: registry.getChannelInfo(name) ?? null };
    },

    // ── model.listLocalModels ─────────────────────────────
    listLocalModels: (): { models: LocalModelEntry[] } => {
      return { models: listLocalModels() };
    },

    // ── model.setChannelRole ──────────────────────────────
    async setChannelRole(params: unknown): Promise<unknown> {
      const { role, channel } = (params ?? {}) as { role?: string; channel?: string };
      if (!role || !channel) {
        throw new Error('model.setChannelRole requires "role" and "channel"');
      }
      if (!registry.setRoleMapping) {
        throw new Error('setRoleMapping not supported by registry');
      }
      registry.setRoleMapping(role, channel);
      emit?.(UI_EVENT.MODEL_CHANGE, { action: 'setChannelRole', role, channel });
      return { ok: true, role, channel };
    },

    // ── model.setLocalConfig ─────────────────────────────
    setLocalConfig(params: unknown): { ok: true } {
      const { ollamaUrl } = (params ?? {}) as { ollamaUrl?: string };
      if (!configureLocalModel) {
        throw new Error('configureLocalModel not supported by backend');
      }
      configureLocalModel({ ollamaUrl });
      emit?.(UI_EVENT.MODEL_CHANGE, { action: 'setLocalConfig', ollamaUrl });
      return { ok: true };
    },

    // ── model.localStart ─────────────────────────────────
    async localStart(params: unknown): Promise<unknown> {
      const name = (params as { name?: string } | undefined)?.name;
      if (!name) throw new Error('model.localStart requires "name"');
      if (!localModelOps?.start) throw new Error('local model start not supported by backend');
      const info = await localModelOps.start(name);
      emit?.(UI_EVENT.MODEL_CHANGE, { action: 'localStart', name, info });
      return { ok: true, name, info };
    },

    // ── model.localStop ──────────────────────────────────
    async localStop(params: unknown): Promise<unknown> {
      const name = (params as { name?: string } | undefined)?.name;
      if (!name) throw new Error('model.localStop requires "name"');
      if (!localModelOps?.stop) throw new Error('local model stop not supported by backend');
      await localModelOps.stop(name);
      emit?.(UI_EVENT.MODEL_CHANGE, { action: 'localStop', name });
      return { ok: true, name };
    },

    // ── model.localSwitch ────────────────────────────────
    async localSwitch(params: unknown): Promise<unknown> {
      const name = (params as { name?: string } | undefined)?.name;
      if (!name) throw new Error('model.localSwitch requires "name"');
      if (!localModelOps?.switch) throw new Error('local model switch not supported by backend');
      const info = await localModelOps.switch(name);
      emit?.(UI_EVENT.MODEL_CHANGE, { action: 'localSwitch', name, info });
      return { ok: true, name, info };
    },

    // ── model.toggle ─────────────────────────────────────
    toggle(): { ok: true } {
      // 循环切换主 provider（Ctrl+P 语义）：委托 loop.toggleProvider。
      // 切换后 UI 侧可经 model.getActive / state.get 读回当前 provider。
      const loop = getLoop?.();
      if (!loop?.toggleProvider) {
        throw new Error('model.toggle not supported (loop.toggleProvider unavailable)');
      }
      loop.toggleProvider();
      emit?.(UI_EVENT.MODEL_CHANGE, { action: 'toggle' });
      return { ok: true };
    },

    // ── model.localRegister ──────────────────────────────
    async localRegister(params: unknown): Promise<unknown> {
      const opts = (params ?? {}) as Record<string, unknown>;
      if (!opts.name || !opts.modelFile) {
        throw new Error('model.localRegister requires "name" and "modelFile"');
      }
      if (!localModelOps?.register) throw new Error('local model register not supported by backend');
      const entry = await localModelOps.register(opts);
      emit?.(UI_EVENT.MODEL_CHANGE, { action: 'localRegister', name: opts.name });
      return { ok: true, name: opts.name, entry };
    },

    // ── model.localUnregister ────────────────────────────
    async localUnregister(params: unknown): Promise<unknown> {
      const name = (params as { name?: string } | undefined)?.name;
      if (!name) throw new Error('model.localUnregister requires "name"');
      if (!localModelOps?.unregister) throw new Error('local model unregister not supported by backend');
      const ok = await localModelOps.unregister(name);
      emit?.(UI_EVENT.MODEL_CHANGE, { action: 'localUnregister', name });
      return { ok, name };
    },

    // ── model.localScan ──────────────────────────────────
    async localScan(): Promise<unknown> {
      if (!localModelOps?.scanUnregistered) throw new Error('local model scan not supported by backend');
      const models = await localModelOps.scanUnregistered();
      return { ok: true, models };
    },
  };
}
