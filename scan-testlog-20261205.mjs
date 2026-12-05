import fs from 'node:fs';
const t = fs.readFileSync('test-run-20261205.log', 'utf8').split(/\r?\n/);
const keys = ['Unhandled', 'unhandled', 'emitUnexpectedExit', 'FAIL ', 'Error:', 'Test Files', 'Tests ', 'Errors'];
const hits = [];
for (let i = 0; i < t.length; i++) {
  if (keys.some((k) => t[i].includes(k))) hits.push([i + 1, t[i]]);
}
console.log('lines:', t.length, 'hits:', hits.length);
for (const [n, l] of hits.slice(0, 60)) console.log(n + ': ' + l.slice(0, 260));
