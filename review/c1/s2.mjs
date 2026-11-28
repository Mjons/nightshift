import { launch, sleep } from './attach.mjs';
const b = await launch(9344); await b.size(1280,800); await b.go('http://127.0.0.1:4780/'); await sleep(600);
const T=(i,t)=>b.eval(`(()=>{const e=document.querySelectorAll('input:not([type=radio]):not([type=checkbox])')[${i}];e.focus();return 1})()`).then(()=>b.send('Input.insertText',{text:t}));
await T(0,'Michael'); await T(1,'nightshift-pass');
await T(2,'Downtown Hoops Kids Club'); await T(3,'Youth basketball club, ages 8 to 14, two practices a week and Saturday games');
await T(4,'/home/nsdev/does-not-exist');
await b.clickText('Add the two kid lines');
await b.click('button[type=submit]'); await sleep(1000);
await b.shot('/tmp/ns-review-c1/02-bad-folder.png');
console.log(await b.eval('document.body.innerText.slice(-600)'));
// fix folder
await b.eval(`(()=>{const e=document.querySelectorAll('input:not([type=radio]):not([type=checkbox])')[4]; e.focus(); e.select(); return 1})()`);
console.log(await b.eval(`document.querySelectorAll('input').length`));
b.close();
