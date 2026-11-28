import { launch, sleep } from './attach.mjs';
const b = await launch(9344);
await b.type('#chatbox-input','Atlas'); await b.enter(); await sleep(1500);
await b.shot('/tmp/ns-review-c1/04-ask.png'); console.log(await b.eval('document.body.innerText'));
await b.type('#chatbox-input','I spent two hours rewriting the Saturday game schedule and texting it to coaches.'); await b.enter();
await sleep(800); await b.shot('/tmp/ns-review-c1/05-drafting.png');
await sleep(4500); await b.shot('/tmp/ns-review-c1/06-brief.png');
console.log('-----'); console.log(await b.eval('document.body.innerText'));
b.close();
