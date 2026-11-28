import { launch, sleep } from './attach.mjs';
const b = await launch(9344);
await b.type('#chatbox-input','I answered the same practice questions in the group chat three times.'); await b.enter(); await sleep(3000);
await b.shot('/tmp/ns-review-c1/13-day2-answered.png');
console.log(await b.eval('document.body.innerText.slice(150)'));
await b.clickText('Show me').catch(e=>console.log('no show me'));
await sleep(2500); await b.shot('/tmp/ns-review-c1/14-loadmap.png');
console.log('-----'); console.log(await b.eval('document.body.innerText.slice(150)'));
b.close();
