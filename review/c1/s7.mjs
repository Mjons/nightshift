import { launch, sleep } from './attach.mjs';
const b = await launch(9344);
await b.clickText('Confirm brief'); await sleep(1500); await b.shot('/tmp/ns-review-c1/09-working.png');
await sleep(9000); await b.shot('/tmp/ns-review-c1/10-after-wait.png');
console.log(await b.eval('document.body.innerText'));
console.log(await b.eval('JSON.stringify([...document.querySelectorAll(".inbox-item")].map(e=>e.textContent))'));
b.close();
