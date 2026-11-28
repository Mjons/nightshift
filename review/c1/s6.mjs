import { launch, sleep } from './attach.mjs';
const b = await launch(9344);
await b.eval(`(()=>{const e=document.getElementById('red-lines-edit'); e.focus(); e.setSelectionRange(e.value.length,e.value.length); return 1})()`);
await b.send('Input.insertText',{text:'\nNo agent shares a player photo.'});
console.log(await b.eval('JSON.stringify([...document.querySelectorAll("button")].map(x=>x.textContent.trim()))'));
await b.eval(`(()=>{const e=[...document.querySelectorAll('button')].find(x=>/^save/i.test(x.textContent.trim())); if(e) e.click(); return !!e})()`); await sleep(800);
await b.shot('/tmp/ns-review-c1/08-redlines-saved.png');
console.log(await b.eval('document.body.innerText.slice(-700)'));
b.close();
