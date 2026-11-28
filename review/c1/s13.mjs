import { launch, sleep } from './attach.mjs';
import fs from 'node:fs';
const b = await launch(9344);
for (const p of ['state','thread','inbox','events']) {
  const t = await b.eval(`fetch('/api/${p}',{credentials:'include'}).then(r=>r.status+'\\n'+'' ).then(async s=>s)`);
  const body = await b.eval(`fetch('/api/${p}',{credentials:'include'}).then(r=>r.text())`);
  fs.writeFileSync(`/tmp/ns-review-c1/api-${p}.json`, body); console.log(p, t.trim(), body.length);
}
// also page text of whole DOM incl. hidden
fs.writeFileSync('/tmp/ns-review-c1/dom.html', await b.eval('document.documentElement.outerHTML'));
b.close();
