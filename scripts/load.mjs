// Sends events as fast as CONNECTIONS allows and waits until every webhook has arrived.
// node scripts/load.mjs <api key>   (start the app with ALLOW_PRIVATE_ENDPOINTS=true)
import { createServer } from 'node:http';
import { cpus } from 'node:os';

const key = process.argv[2];
const base = process.env.BASE_URL ?? 'http://127.0.0.1:3000';
const total = Number(process.env.EVENTS ?? 20000);
const connections = Number(process.env.CONNECTIONS ?? 50);
if (!key) { console.error('Usage: node scripts/load.mjs <api key>'); process.exit(1); }

const seen = new Set();
let extra = 0;
const e2e = [];
let finished;
const allArrived = new Promise((r) => { finished = r; });
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; }).on('end', () => {
    res.writeHead(204).end();
    const { id, data } = JSON.parse(body);
    if (seen.has(id)) { extra++; return; }
    seen.add(id);
    e2e.push(Date.now() - data.sentAt);
    if (seen.size === total) finished();
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const post = (path, body) => fetch(base + path, { method: 'POST', body: JSON.stringify(body), headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } });
const made = await post('/v1/endpoints', { url: `http://127.0.0.1:${server.address().port}/`, eventTypes: ['load.test'] });
if (made.status !== 201) { console.error(made.status, await made.text()); process.exit(1); }
const endpoint = await made.json();

const accept = [];
let next = 0, failed = 0;
const start = Date.now();
await Promise.all(Array.from({ length: connections }, async () => {
  while (next < total) {
    next++;
    const t = performance.now();
    const res = await post('/v1/events', { type: 'load.test', payload: { sentAt: Date.now() } });
    await res.arrayBuffer();
    accept.push(performance.now() - t);
    if (res.status !== 202) failed++;
  }
}));
const acceptedIn = (Date.now() - start) / 1000;
if (failed) { console.error(`${failed} requests were refused (is the key's rate limit high enough?)`); process.exit(1); }
await Promise.race([allArrived, new Promise((_, no) => setTimeout(() => no(new Error(`Only ${seen.size} of ${total} arrived`)), 300_000).unref())]);
const deliveredIn = (Date.now() - start) / 1000;
await fetch(`${base}/v1/endpoints/${endpoint.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${key}` } });

const pct = (a, p) => a.sort((x, y) => x - y)[Math.floor((a.length - 1) * p)].toFixed(0);
console.log(JSON.stringify({
  cpu: `${cpus().length} x ${cpus()[0].model}`, events: total, connections,
  acceptedPerSecond: Math.round(total / acceptedIn), deliveredPerSecond: Math.round(total / deliveredIn),
  acceptMs: { p50: pct(accept, 0.5), p95: pct(accept, 0.95), p99: pct(accept, 0.99) },
  endToEndMs: { p50: pct(e2e, 0.5), p95: pct(e2e, 0.95), p99: pct(e2e, 0.99) }, lost: total - seen.size, duplicates: extra,
}, null, 2));
server.close(); server.closeAllConnections();
