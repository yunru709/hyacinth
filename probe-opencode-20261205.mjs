/**
 * 3.3 实测（生产路径）：opencode 中转的 deepseek-v4.1-flash，
 * 发送「assistant 带 tool_calls、无 reasoning_content」的历史，看是否 400。
 *
 * 对照 compatible.ts:496-500：该分支在「无 thinking + 有 tool_calls」时**省略**
 * reasoning_content。若此处 400，说明报告 3.3.2 的文档口径成立，代码要改。
 */
import fs from 'node:fs';

const env = {};
for (const line of fs.readFileSync('C:/Users/74689/.agent/.env', 'utf8').split(/\r?\n/)) {
  const s = line.trim();
  if (!s || s.startsWith('#')) continue;
  const i = s.indexOf('=');
  if (i > 0) env[s.slice(0, i).trim()] = s.slice(i + 1).trim();
}
const key = env.OPENCODE_API_KEY;
if (!key) { console.log('NO_KEY'); process.exit(1); }

const body = {
  model: 'deepseek-v4.1-flash',
  messages: [
    { role: 'user', content: '用 noop 工具跑一下' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'noop', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
  ],
  tools: [{
    type: 'function',
    function: {
      name: 'noop',
      description: 'noop',
      parameters: { type: 'object', properties: {} },
    },
  }],
  stream: false,
};

const url = 'https://opencode.ai/inference/go/openai/v1/chat/completions';
try {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  console.log('STATUS', res.status);
  const text = await res.text();
  console.log('BODY', text.slice(0, 800));
} catch (e) {
  console.log('FETCH_ERROR', e && e.message);
}
