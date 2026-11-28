import { launch, sleep } from './attach.mjs';
const b = await launch(9344);
await b.clickText('Hand off'); await sleep(5000);
await b.shot('/tmp/ns-review-c1/16-handoff2.png');
console.log(await b.eval('document.body.innerText.slice(150)'));
await b.clickText('Confirm brief').catch(e=>console.log('noconfirm')); await sleep(9000);
await b.shot('/tmp/ns-review-c1/17-handoff2-done.png');
console.log('----');console.log(await b.eval('document.body.innerText.slice(150)'));
b.close();
