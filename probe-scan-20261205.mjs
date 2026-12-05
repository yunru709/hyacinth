import fs from 'node:fs';
const p = 'C:/Users/74689/.agent/sessions/normal/webui_20261205-153310-b237c9/conversation.jsonl';
const t = fs.readFileSync(p, 'utf8');
const LT = String.fromCharCode(60);
const PIPE = String.fromCharCode(124);
let i = -1, c = 0;
while ((i = t.indexOf('BASHOUT', i + 1)) >= 0) {
  c++;
  const seg = t.slice(i, i + 140).split(LT).join('@LT@').split(PIPE).join('@PIPE@');
  console.log('#' + c, JSON.stringify(seg));
}
console.log('total BASHOUT occurrences:', c);
