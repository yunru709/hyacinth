/**
 * 3.3 实测：验证 DeepSeek 对「无 reasoning_content + 有 tool_calls」的历史是否 400。
 * 只用一次真实请求，不输出 key。
 */
import fs from 'node:fs';

const envPath = 'C:/Users/74689/.agent/.env';
const env = {};
for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
  const s = line.trim();
  if (!s || s.startsWith('#')) continue;
  const i = s.indexOf('=');
  if (i > 0) env[s.slice(0, i).trim()] = s.slice(i + 1).trim();
}
const key = env.DEEPSEEK_API_KEY;
if (!key) {
  console.log('NO_KEY');
  process.exit(1);
}

const body = {
  model: 'deepseek-chat',
  messages: [
    { role: 'user', content: '用 noop 工具跑一下' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'noop', arguments: '{}' } }],
      // 注意：这里**故意不写** reasoning_content
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
  ],
  tools: [{
    type: 'function',
    function: {
      name: 'noop',
      description: 'noop',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  }],
  thinking: { type: 'enabled' },
  stream: false,
};

const res = await fetch('https://api.deepseek.com/v1/chat/completions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
  body: JSON.stringify(body),
});
console.log('STATUS', res.status);
const text = await res.text();
console.log('BODY', text.slice(0, 1000));
