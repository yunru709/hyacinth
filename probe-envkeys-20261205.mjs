import fs from 'node:fs';
const p = 'C:/Users/74689/.agent/.env';
const t = fs.readFileSync(p, 'utf8');
const names = [];
for (const line of t.split(/\r?\n/)) {
  const s = line.trim();
  if (!s || s.startsWith('#')) continue;
  const i = s.indexOf('=');
  if (i > 0) {
    const k = s.slice(0, i).trim();
    const v = s.slice(i + 1).trim();
    names.push(k + (v.length > 0 ? '  (has value, len=' + v.length + ')' : '  (EMPTY)'));
  }
}
console.log('KEY NAMES ONLY:');
console.log(names.join('\n'));
