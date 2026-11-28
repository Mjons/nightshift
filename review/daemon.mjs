// Browser daemon: POST JS to :4779/run; it runs with b (cdp driver), a (api), sleep in scope.
import http from 'node:http';
import { launch, sleep } from '/tmp/ns-tools/cdp.mjs';
import { api } from './api.mjs';
const b = await launch(9344); await b.size(1280, 800);
const a = api(Number(process.env.APP_PORT || 4770));
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  try {
    const fn = new AsyncFunction('b', 'a', 'sleep', body);
    const out = await fn(b, a, sleep);
    res.end(JSON.stringify(out === undefined ? 'ok' : out, null, 1) + '\n');
  } catch (e) { res.statusCode = 500; res.end('ERR ' + e.message + '\n'); }
}).listen(4779, '127.0.0.1');
