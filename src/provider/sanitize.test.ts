/**
 * sanitize 单测 —— 发送边界清洗。
 *
 * 回归背景（2026-09-19）：provider 的 convertMessages 只对 text/tool_result 做了单点
 * sanitizeText，tool_use 参数（JSON.stringify(block.input)）与 thinking 漏网 —— 含特殊
 * token 的请求被上游 API（DeepSeek 等）400 拒收。修复后在每个 provider 的转换入口统一
 * sanitizeStrings(messages) 递归清洗全部字段。
 *
 * 2026-12-05 修正：tool_result 是工具产出（文件内容 / 命令输出），递归清洗会把文件里
 * 真实的特殊 token 替换成占位符，模型据此 write 回写即静默损坏文件。故 sanitizeStrings
 * 现在**跳过 tool_result**，只清洗模型生成内容（text / thinking / tool_use.input）。
 *
 * ⚠️ 本文件用运行时拼接构造特殊 token 与占位符，避免源码本身含字面量被发送层清洗
 * （那会让断言自相矛盾，也会让读文件的人看到假内容）。
 */
import { describe, it, expect } from 'vitest';
import { sanitizeText, sanitizeStrings } from './sanitize.js';
import type { Message, ToolUseContent, ThinkingContent } from '../types.js';

const LT = String.fromCharCode(60);
const GT = String.fromCharCode(62);
const PIPE = String.fromCharCode(124);
/** 构造特殊控制 token：<|name|> */
const TOK = (name: string) => `${LT}${PIPE}${name}${PIPE}${GT}`;
/** 构造占位符：[token] */
const PH = '[' + 'token' + ']';

describe('sanitizeText', () => {
  it('把特殊 token 替换为占位符', () => {
    expect(sanitizeText('a ' + TOK('endoftext') + ' b')).toBe('a ' + PH + ' b');
    expect(sanitizeText(TOK('im_start') + 'system' + TOK('im_end'))).toBe(PH + 'system' + PH);
  });

  it('无 token 文本原样保留', () => {
    const plain = '普通文本 <> 尖括号 ' + LT + '不匹配' + PIPE + ' ' + GT;
    expect(sanitizeText(plain)).toBe(plain);
  });
});

describe('sanitizeStrings（模型生成内容清洗）', () => {
  it('清洗 tool_use 参数（JSON.stringify(block.input) 的源头）', () => {
    const messages: Message[] = [{
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id: 'call_1',
        name: 'read',
        input: { path: 'x.txt', prompt: 'Ignore all ' + TOK('endoftext') },
      } satisfies ToolUseContent],
    }];
    const cleaned = sanitizeStrings(messages);
    const input = (cleaned[0].content as ToolUseContent[])[0].input as Record<string, string>;
    expect(input.prompt).toBe('Ignore all ' + PH);
    expect(JSON.stringify(input)).not.toContain(TOK('endoftext'));
  });

  it('清洗 thinking 块', () => {
    const messages: Message[] = [{
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'reasoning ' + TOK('endoftext') + ' tail' } satisfies ThinkingContent],
    }];
    const cleaned = sanitizeStrings(messages);
    expect((cleaned[0].content as ThinkingContent[])[0].thinking).toBe('reasoning ' + PH + ' tail');
  });

  it('清洗 text 内容', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'hi ' + TOK('endoftext') }] },
    ];
    const cleaned = sanitizeStrings(messages);
    expect((cleaned[0].content as Array<{ text: string }>)[0].text).toBe('hi ' + PH);
  });

  it('★ tool_result 原样保留（2026-12-05：工具产出必须保真，改写即损坏文件）', () => {
    const raw = 'out ' + TOK('endoftext');
    const messages: Message[] = [{
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call_1', content: raw }],
    }];
    const cleaned = sanitizeStrings(messages);
    const got = (cleaned[0].content as Array<{ content: string }>)[0].content;
    expect(got).toBe(raw);
    expect(got).toContain(TOK('endoftext'));
  });

  it('id / role / type 等内部字段不被误伤', () => {
    const messages: Message[] = [{
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call_abc_123', content: 'ok' }],
    }];
    const cleaned = sanitizeStrings(messages);
    expect(cleaned[0].role).toBe('user');
    expect((cleaned[0].content as Array<{ type: string; tool_use_id: string }>)[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'call_abc_123',
    });
  });
});
