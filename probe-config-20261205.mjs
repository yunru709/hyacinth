import fs from 'node:fs';
const p = 'C:/Users/74689/.agent/config.json';
if (!fs.existsSync(p)) {
  console.log('NOT_EXIST');
  process.exit(0);
}
const j = JSON.parse(fs.readFileSync(p, 'utf8'));
const mask = (o) => {
  if (!o || typeof o !== 'object') return;
  for (const k of Object.keys(o)) {
    if (/key|token|secret|password/i.test(k) && typeof o[k] === 'string') o[k] = '***';
    else mask(o[k]);
  }
};
const red = JSON.parse(JSON.stringify(j));
mask(red);
console.log('TOP_KEYS:', Object.keys(red).join(','));
for (const k of Object.keys(red)) {
  if (/provider|model|llm|channel/i.test(k)) {
    console.log('--- ' + k + ' ---');
    console.log(JSON.stringify(red[k]).slice(0, 1500));
  }
}
