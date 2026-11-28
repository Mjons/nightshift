import { launch, sleep } from './attach.mjs';
const b = await launch(9344);
await b.clickText('← Needs You').catch(()=>{});
await b.clickText('+1 day'); await sleep(3500);
await b.shot('/tmp/ns-review-c1/12-day2.png');
console.log(await b.eval('document.body.innerText'));
b.close();
