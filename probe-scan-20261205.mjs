import fs from 'node:fs';
const p = 'C:/Users/74689/.agent/sessions/normal/webui_20261205-153310-b237c9/conversation.jsonl';
const t = fs.readFileSync(p, 'utf8');
const LT = String.fromCharCode(60);
const PIPE = String.fromCharCode(124);
const ARROW = String.fromCharCode(8594);
const needle = '1' + ARROW + 'alpha';
let i = -1, c = 0;
while ((i = t.indexOf(needle, i + 1)) >= 0) {
  c++;
  const seg = t.slice(i, i + 200).split(LT).join('@LT@').split(PIPE).join('@PIPE@');
  console.log('#' + c, JSON.stringify(seg));
}
console.log('total read-result occurrences:', c);
