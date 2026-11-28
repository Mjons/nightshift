import { launch, sleep } from './attach.mjs';
const b = await launch(9344);
await b.eval(`(()=>{const e=document.querySelectorAll('input:not([type=radio]):not([type=checkbox])')[4]; e.focus(); e.select(); return 1})()`);
await b.send('Input.insertText',{text:'/home/nsdev/clubs/downtown-hoops'});
await b.click('button[type=submit]'); await sleep(2000);
await b.shot('/tmp/ns-review-c1/03-name-chief.png');
console.log(await b.eval('document.body.innerText'));
b.close();
