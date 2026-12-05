import fs from 'node:fs';
import { sanitizeStrings } from './dist/provider/sanitize.js';

const LT = String.fromCharCode(60);
const PIPE = String.fromCharCode(124);
const GT = String.fromCharCode(62);
const TOK = LT + PIPE + 'endoftext' + PIPE + GT;
const PH = '[' + 'token' + ']';

// 1) tool_result 必须保真
const m1 = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'out ' + TOK }] }];
const o1 = sanitizeStrings(m1);
const keptRaw = o1[0].content[0].content === 'out ' + TOK;
const noPh = !o1[0].content[0].content.includes(PH);
console.log('tool_result 保真:', keptRaw, '| 未被替换:', noPh);

// 2) text 仍被清洗（回归不能丢）
const m2 = [{ role: 'user', content: [{ type: 'text', text: 'hi ' + TOK }] }];
const o2 = sanitizeStrings(m2);
console.log('text 仍清洗:', o2[0].content[0].text === 'hi ' + PH);

// 3) tool_use.input 仍被清洗
const m3 = [{ role: 'assistant', content: [{ type: 'tool_use', id: 'c', name: 'n', input: { p: 'x ' + TOK } }] }];
const o3 = sanitizeStrings(m3);
console.log('tool_use 仍清洗:', o3[0].content[0].input.p === 'x ' + PH);

// 4) 检查源码注释里的字面量是否被反噬（hex 判断是否含 3c7c）
const src = fs.readFileSync('src/provider/sanitize.ts', 'utf8');
const hit = src.includes('<|') ? '含真 <|' : '不含 <|';
const phCount = (src.match(/\[token\]/g) || []).length;
console.log('sanitize.ts 注释:', hit, '| [token] 出现次数:', phCount);
