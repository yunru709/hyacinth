/**
 * AutomationRule 运行时（2026-10-30）
 *
 * ────────────────────────────────────────────────────────────────────────────
 * 职责：**事件 → 找出匹配的规则 → 逐条执行**
 * ────────────────────────────────────────────────────────────────────────────
 * 这是"链路定义"变成"实际动作"的那一步，也是 TriggerHub 收敛点①的雏形：
 * 所有触发源都往这里投事件，本模块按规则表路由到 runner。
 *
 * ────────────────────────────────────────────────────────────────────────────
 * 事件命名约定（关键，别乱改）
 * ────────────────────────────────────────────────────────────────────────────
 *   afterWatch:<kind>        watch 监控命中（kind = file/http/process/port/ui_region）
 *   afterWatch:<kind>#<id>   同上，但带监控项 id（用于精确匹配某一条规则的 probe）
 *   afterScheduleTask        定时任务触发
 *   <loopHook>               工具/回合钩子（afterToolExecute、onTurnEnd…）
 *
 * 为什么 probe 规则用 `#id` 后缀：同一 kind 下可能同时存在多个监控项
 * （监控 A 日志 和 监控 B 日志 都是 file），只按 kind 匹配会让 A 的命中
 * 触发 B 的规则 —— 这在自动化里是灾难。所以要能精确定位到"哪个监控项"。
 *
 * ────────────────────────────────────────────────────────────────────────────
 * 失败隔离（与 tool-links 一致）
 * ────────────────────────────────────────────────────────────────────────────
 * 一条规则失败不影响其它规则；本函数**不抛错**（事件源多是后台循环）。
 * 每条规则的执行结果都通过 record 回调留痕（收敛点③）。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { RuleEvent, RunnerContext, RunResult } from './runner.js';
import { runRule } from './runner.js';
import type { AutomationRule } from './types.js';

/** 运行时事件：在 RuleEvent 基础上加事件名（用于匹配） */
export interface AutomationEvent extends RuleEvent {
  /** 事件名，如 `afterWatch:process` / `afterWatch:process#w1` / `afterToolExecute:write` */
  eventName: string;
}

export interface RuleRunOutcome {
  ruleId: string;
  ruleName: string;
  result: RunResult;
}

/**
 * 规则是否匹配该事件。
 *
 * @param armedWatchIds 规则 arm 时登记的 watchId 映射（ruleId → watchId），
 *        probe 类规则靠它做精确匹配；未提供时退化为按 kind 宽松匹配（并计数告警）
 */
export function ruleMatches(
  rule: AutomationRule,
  event: AutomationEvent,
  armedWatchIds?: ReadonlyMap<string, string>,
): boolean {
  if (!rule.enabled) return false;
  const w = rule.when;

  if (w.kind === 'event') {
    // 允许写前缀：'afterWatch' 覆盖 'afterWatch:process'
    return event.eventName === w.event || event.eventName.startsWith(`${w.event}:`);
  }

  if (w.kind === 'probe') {
    const expectedKind = `afterWatch:${w.probe.kind}`;
    // 带 #id 的事件：精确比对本规则 arm 的那个 watchId
    if (event.eventName.includes('#')) {
      const watchId = armedWatchIds?.get(rule.id);
      if (!watchId) return false; // 规则没 arm 过，不该被任何带 id 的事件触发
      return event.eventName === `${expectedKind}#${watchId}`;
    }
    // 不带 id 的宽松事件：仅在不做精确匹配时兜底（批量/测试场景）
    return event.eventName === expectedKind;
  }

  // time 类由时间源以 `afterTime:<ruleId>` 形式投递
  return event.eventName === `afterTime:${rule.id}`;
}

/** 找出所有匹配的规则（保持规则表顺序 = 执行顺序） */
export function matchRules(
  rules: readonly AutomationRule[],
  event: AutomationEvent,
  armedWatchIds?: ReadonlyMap<string, string>,
): AutomationRule[] {
  return rules.filter((r) => ruleMatches(r, event, armedWatchIds));
}

/**
 * 执行所有匹配的规则。
 *
 * 失败隔离：单条规则抛错只影响它自己（runRule 内部已兜底，这里再包一层防编程错误）。
 */
// ── 自激防护（2026-11-30 审计修复）──────────────────────────────
// 问题：规则 A 监听 `afterToolExecute`、动作是 wake ⇒ 唤醒 agent ⇒ agent 调工具
// ⇒ 又发 afterToolExecute ⇒ 规则 A 再触发 … 一圈 = 一次完整模型调用，无预算上限。
// 更危险的是「出口工具」：finish_goal / suspend 执行完也走同一个 afterToolExecute，
// 若被规则 wake，会话的结束信号又变成继续信号 ⇒ loop 永远停不下来。
//
// 两道闸：
//   1) 派发链重入检测：同一链上同一规则只执行一次（链深上限 5）；
//   2) 出口工具事件豁免：finish_goal / suspend / exit_goal 的 afterToolExecute
//      不触发任何自动化规则（结束信号不该被消费成继续信号）。
interface DispatchChain {
  depth: number;
  executedRules: Set<string>;
}
const dispatchChain = new AsyncLocalStorage<DispatchChain>();
const MAX_CHAIN_DEPTH = 5;

/** 出口工具：执行即代表「本轮要结束」 */
const EXIT_TOOLS = new Set(['finish_goal', 'suspend', 'exit_goal']);

function isExitToolEvent(event: AutomationEvent): boolean {
  const m = /^afterToolExecute:(.+)$/.exec(event.eventName);
  return m ? EXIT_TOOLS.has(m[1]) : false;
}

/**
 * 执行所有匹配的规则。
 *
 * 失败隔离：单条规则抛错只影响它自己（runRule 内部已兜底，这里再包一层防编程错误）。
 *
 * 自激防护（2026-11-30）：
 *   · 出口工具事件直接跳过（防「结束信号 → wake → 继续」的 loop 无法停止）；
 *   · AsyncLocalStorage 记录派发链，同一链上同一规则只跑一次（防规则→事件→规则）。
 */
export async function runMatchingRules(
  rules: readonly AutomationRule[],
  event: AutomationEvent,
  ctx: RunnerContext,
  armedWatchIds?: ReadonlyMap<string, string>,
): Promise<RuleRunOutcome[]> {
  // 闸 1：出口工具事件不触发任何规则（结束信号 ≠ 继续信号）
  if (isExitToolEvent(event)) {
    console.warn(
      `[automation] 出口工具事件 ${event.eventName} 不触发规则（防 loop 无法停止）`,
    );
    return [];
  }

  // 闸 2：派发链重入检测
  const parent = dispatchChain.getStore();
  const chain: DispatchChain = {
    depth: (parent?.depth ?? -1) + 1,
    executedRules: new Set(parent?.executedRules ?? []),
  };
  if (chain.depth > MAX_CHAIN_DEPTH) {
    console.warn(
      `[automation] 派发链深度 ${chain.depth} 超过 ${MAX_CHAIN_DEPTH}，停止（防自激）`,
    );
    return [];
  }

  const matched = matchRules(rules, event, armedWatchIds).filter(
    (r) => !chain.executedRules.has(r.id),
  );
  if (matched.length === 0) return [];

  const outcomes: RuleRunOutcome[] = [];
  return dispatchChain.run(chain, async () => {
    for (const rule of matched) {
      chain.executedRules.add(rule.id);
      try {
        const result = await runRule(rule, event, ctx);
        outcomes.push({ ruleId: rule.id, ruleName: rule.name, result });
      } catch (err) {
        // runRule 理论上不抛；真抛了说明是编程错误，记下来但不拖垮其它规则
        const msg = (err as Error).message;
        console.error(`[automation] 规则 "${rule.name}"(${rule.id}) 执行异常: ${msg}`);
        outcomes.push({
          ruleId: rule.id,
          ruleName: rule.name,
          result: { ok: false, steps: [], error: msg },
        });
      }
    }
    return outcomes;
  });
}
