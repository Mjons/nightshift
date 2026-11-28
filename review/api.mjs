// Tiny API client with cookie jar. Usage: const a = api(4770); await a.post('/api/x', {...})
export function api(port) {
  const base = `http://127.0.0.1:${port}`;
  let cookie = '';
  async function call(method, path, body) {
    const r = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-nightshift': '1', cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const sc = r.headers.getSetCookie?.() || [];
    if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json };
  }
  return { get: (p) => call('GET', p), post: (p, b = {}) => call('POST', p, b), patch: (p, b) => call('PATCH', p, b) };
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function waitFor(fn, ms = 30000, step = 400) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout waiting'); await sleep(step); }
}
