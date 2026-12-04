// 静态风险模式扫描 —— 只读，不改任何文件
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SRC = path.join(ROOT, 'src');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

const files = walk(SRC).filter(f => !f.endsWith('.test.ts') && !f.endsWith('.d.ts'));

const patterns = [
  ['any',            /\b:\s*any\b/g],
  ['as-any',         /\bas\s+any\b/g],
  ['ts-ignore',      /@ts-(ignore|expect-error)/g],
  ['nonnull',        /[A-Za-z_$][\w$]*!\./g], // 粗略：foo!. 形式
  ['empty-catch',    /catch\s*(\([^)]*\))?\s*\{\s*\}/g],
  ['catch-noop',     /\.catch\(\s*\(\s*\)\s*=>\s*(\{\s*\}|undefined|null)\s*\)/g],
  ['todo',           /\b(TODO|FIXME|HACK|XXX)\b/g],
  ['console',        /\bconsole\.(log|debug|info|warn|error)\b/g],
  ['sync-io',        /\b(readFileSync|writeFileSync|existsSync|readdirSync|statSync|mkdirSync|rmSync)\b/g],
  ['setinterval',    /\bsetInterval\s*\(/g],
  ['addevent',       /\b(addEventListener|emitter\.on|\.once)\s*\(/g],
  ['jsonparse',      /\bJSON\.parse\s*\(/g],
  ['throw-string',   /throw\s+['"`]/g],
  ['proc-env',       /process\.env\.[A-Z_]+/g],
  ['client-in-src',  /['"`]use client['"`]/g],
];

const stats = new Map();
const hits = new Map(patterns.map(([n]) => [n, []]));

for (const f of files) {
  const text = fs.readFileSync(f, 'utf8');
  const rel = path.relative(ROOT, f).replace(/\\/g, '/');
  const lines = text.split(/\r?\n/);
  for (const [name, re] of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const idx = m.index;
      const line = text.slice(0, idx).split(/\r?\n/).length;
      hits.get(name).push({ file: rel, line, text: (lines[line - 1] || '').trim().slice(0, 160) });
      if (hits.get(name).length > 2000) break;
    }
    if (name === 'any' || name === 'as-any' || name === 'nonnull' || name === 'console' || name === 'sync-io') {
      // 只统计，不逐条列
      stats.set(name, (stats.get(name) || 0) + (hits.get(name).filter(h => h.file === rel).length));
    }
  }
}

const report = [];
for (const [name, list] of hits) {
  const byFile = new Map();
  for (const h of list) byFile.set(h.file, (byFile.get(h.file) || 0) + 1);
  const top = [...byFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
  report.push({ name, total: list.length, topFiles: top, samples: list.slice(0, 5) });
}

const outPath = path.join(ROOT, '.review-tmp', 'static-scan.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify({ fileCount: files.length, report }, null, 2));
console.log(`scanned ${files.length} files -> .review-tmp/static-scan.json`);
for (const r of report) {
  console.log(`\n[${r.name}] total=${r.total}`);
  for (const [f, c] of r.topFiles) console.log(`   ${String(c).padStart(4)}  ${f}`);
  if (r.samples.length) console.log('   e.g. ' + r.samples[0].file + ':' + r.samples[0].line + '  ' + r.samples[0].text);
}
