import fs from 'node:fs';
import path from 'node:path';

const CHECK = String.fromCharCode(10003);
const log = fs.readFileSync('test-run-20261205.log', 'utf8');
const seen = new Set();
for (const raw of log.split(/\r?\n/)) {
  const line = raw.replace(/\u001b\[[0-9;]*m/g, '');
  const i = line.indexOf(CHECK + ' ');
  if (i < 0) continue;
  const rest = line.slice(i + 2).trim();
  const m = rest.match(/^(src\/[^\s]+?\.test\.ts)/);
  if (m) seen.add(m[1].replace(/\\/g, '/'));
}

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.test.ts')) out.push(p.replace(/\\/g, '/'));
  }
  return out;
}

const all = walk('src', []);
const missing = all.filter((f) => !seen.has(f));
console.log('seen:', seen.size, '| all:', all.length, '| missing:', missing.length);
for (const m of missing) console.log('MISSING', m);
