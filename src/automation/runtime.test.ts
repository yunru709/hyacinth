/**
 * AutomationRule 运行时测试（2026-10-30）
 *
 * 重点在**匹配精度**：同一 kind 下会有多个监控项（都监控日志文件的 A 和 B），
 * 只按 kind 匹配会让 A 的命中触发 B 的规则 —— 在自动化里这是灾难。
 * 所以 probe 类必须能精确到 watchId。
 */

import { describe, expect, it, vi } from 'vitest';

import { matchRules, ruleMatches, runMatchingRules } from './runtime.js';
import type { AutomationEvent } from './runtime.js';
import type { RunnerContext } from './runner.js';
import type { AutomationRule } from './types.js';

function rule(over: Partial<AutomationRule> = {}): AutomationRule {
  return {
    id: 'r1',
    name: 'test',
    enabled: true,
    when: { kind: 'event', event: 'afterWatch' },
    do: [{ sink: 'invoke', tool: 'say', args: { content: 'x' } }],
    ...over,
  };
}

function ev(eventName: string): AutomationEvent {
  return { eventName, source: 'watch', name: 'n', at: Date.now(), payload: { kind: 'process' } };
}

describe('ruleMatches：event 类', () => {
  it('精确事件名匹配', () => {
    const r = rule({ when: { kind: 'event', event: 'afterToolExecute:write' } });
    expect(ruleMatches(r, ev('afterToolExecute:write'))).toBe(true);
    expect(ruleMatches(r, ev('afterToolExecute:edit'))).toBe(false);
  });

  it('前缀覆盖子事件（afterWatch 匹配 afterWatch:process）', () => {
    const r = rule({ when: { kind: 'event', event: 'afterWatch' } });
    expect(ruleMatches(r, ev('afterWatch:process'))).toBe(true);
    expect(ruleMatches(r, ev('afterWatch:file'))).toBe(true);
    expect(ruleMatches(r, ev('afterToolExecute:write'))).toBe(false);
  });

  it('disabled 的规则永不匹配', () => {
    const r = rule({ enabled: false });
    expect(ruleMatches(r, ev('afterWatch:process'))).toBe(false);
  });
});

describe('ruleMatches：probe 类（精确到 watchId）', () => {
  const probeRule = rule({
    id: 'probe-r',
    when: { kind: 'probe', probe: { kind: 'file', spec: { path: 'a.log' } } },
  });

  it('带 #id 的事件：只匹配自己 arm 的那个 watchId', () => {
    const armed = new Map([['probe-r', 'w7']]);
    expect(ruleMatches(probeRule, ev('afterWatch:file#w7'), armed)).toBe(true);
    // 同 kind、不同监控项 ⇒ 不匹配（关键：防串线）
    expect(ruleMatches(probeRule, ev('afterWatch:file#w9'), armed)).toBe(false);
  });

  it('规则没 arm 过 ⇒ 带 #id 的事件不匹配（不误触发）', () => {
    expect(ruleMatches(probeRule, ev('afterWatch:file#w7'), new Map())).toBe(false);
  });

  it('不带 #id 的宽松事件按 kind 匹配（批量/测试场景兜底）', () => {
    expect(ruleMatches(probeRule, ev('afterWatch:file'))).toBe(true);
    expect(ruleMatches(probeRule, ev('afterWatch:process'))).toBe(false);
  });
});

describe('ruleMatches：time 类', () => {
  it('按 afterTime:<ruleId> 匹配（只命中自己）', () => {
    const r = rule({ id: 'job-a', when: { kind: 'time', schedule: { intervalMs: 1000 } } });
    expect(ruleMatches(r, ev('afterTime:job-a'))).toBe(true);
    expect(ruleMatches(r, ev('afterTime:job-b'))).toBe(false);
  });
});

describe('matchRules / runMatchingRules', () => {
  it('matchRules 保持规则表顺序', () => {
    const rules = [
      rule({ id: 'a' }),
      rule({ id: 'b', enabled: false }),
      rule({ id: 'c' }),
    ];
    expect(matchRules(rules, ev('afterWatch:process')).map((r) => r.id)).toEqual(['a', 'c']);
  });

  it('runMatchingRules：一条失败不影响其它规则，且不抛错', async () => {
    const rules = [rule({ id: 'bad' }), rule({ id: 'good' })];
    const ctx: RunnerContext = {
      invokeTool: vi.fn(async (tool) => {
        if (tool === 'say') throw new Error('第一轮炸');
        return '';
      }),
      wakeSession: async () => {},
    };

    const out = await runMatchingRules(rules, ev('afterWatch:process'), ctx);
    expect(out).toHaveLength(2);
    expect(out[0].result.ok).toBe(false);
    expect(out[1].result.ok).toBe(false); // 两规则调同一工具，都会炸；重点是不抛异常
  });

  it('无匹配规则时直接返回空数组（零开销）', async () => {
    const ctx: RunnerContext = { invokeTool: vi.fn(), wakeSession: vi.fn() };
    const out = await runMatchingRules([rule({ when: { kind: 'event', event: 'onTurnEnd' } })], ev('afterWatch:process'), ctx);
    expect(out).toEqual([]);
    expect(ctx.invokeTool).not.toHaveBeenCalled();
  });
});

describe('自激防护（2026-11-30 审计修复）', () => {
  it('出口工具事件不触发任何规则（防 loop 无法停止）', async () => {
    const rules = [
      rule({ id: 'wake-on-tool', when: { kind: 'event', event: 'afterToolExecute' } }),
    ];
    const ctx: RunnerContext = { invokeTool: vi.fn(), wakeSession: vi.fn() };
    for (const exitTool of ['finish_goal', 'suspend', 'exit_goal']) {
      const out = await runMatchingRules(rules, ev(`afterToolExecute:${exitTool}`), ctx);
      expect(out, `${exitTool} 不应触发规则`).toEqual([]);
    }
    expect(ctx.wakeSession).not.toHaveBeenCalled();
    expect(ctx.invokeTool).not.toHaveBeenCalled();
  });

  it('普通工具事件仍正常触发（不误伤）', async () => {
    const rules = [
      rule({ id: 'r-write', when: { kind: 'event', event: 'afterToolExecute:write' } }),
    ];
    const ctx: RunnerContext = { invokeTool: vi.fn(async () => 'ok'), wakeSession: vi.fn() };
    const out = await runMatchingRules(rules, ev('afterToolExecute:write'), ctx);
    expect(out).toHaveLength(1);
  });

  it('同一派发链上同一规则只执行一次（规则→事件→规则的环被掐断）', async () => {
    let nested = 0;
    const rules = [
      rule({
        id: 'self-loop',
        when: { kind: 'event', event: 'afterToolExecute' },
        do: [{ sink: 'invoke', tool: 'say', args: { content: 'x' } }],
      }),
    ];
    const ctx: RunnerContext = {
      invokeTool: vi.fn(async () => {
        // 模拟规则动作触发事件 → 再次派发（同一 AsyncLocalStorage 链）
        nested++;
        await runMatchingRules(rules, ev('afterToolExecute:write'), ctx);
        return 'ok';
      }),
      wakeSession: vi.fn(),
    };
    const out = await runMatchingRules(rules, ev('afterToolExecute:write'), ctx);
    // 外层执行 1 次；嵌套派发里同一规则被跳过 ⇒ 只发生 1 次工具调用
    expect(out).toHaveLength(1);
    expect(nested).toBe(1);
  });
});
