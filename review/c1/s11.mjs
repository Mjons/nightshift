import { launch, sleep } from './attach.mjs';
const b = await launch(9344);
await b.clickText('+1 day'); await sleep(4000);
await b.shot('/tmp/ns-review-c1/15-day3.png');
console.log(await b.eval('document.body.innerText.slice(150)'));
b.close();
