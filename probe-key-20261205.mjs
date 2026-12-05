import fs from 'node:fs';
const p = 'C:/Users/74689/.agent/providers.json';
const j = JSON.parse(fs.readFileSync(p, 'utf8'));
for (const id of ['opencode', 'deepseek']) {
  const c = j.providers[id];
  if (!c) { console.log(id, 'MISSING'); continue; }
  const direct = typeof c.apiKey === 'string' && c.apiKey.length > 0;
  const envHas = !!(c.envKey && process.env[c.envKey]);
  console.log(id,
    '| directKey=', direct ? 'yes(len=' + c.apiKey.length + ')' : 'no',
    '| envKey=', c.envKey,
    '| envHas=', envHas);
}
for (const f of ['C:/Users/74689/.agent/.env', 'C:/Users/74689/.agent/env.json', 'C:/Users/74689/.agent/keys.json']) {
  console.log(f, fs.existsSync(f) ? 'EXISTS' : 'no');
}
