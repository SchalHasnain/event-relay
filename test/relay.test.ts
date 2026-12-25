import 'reflect-metadata';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { createApiKey } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { DB, type Db, migrate } from '../src/db.js';
import { type DeliveryQueue, QUEUE, REDIS } from '../src/queue.js';
import { verify } from '../src/signature.js';
import { WorkerService } from '../src/worker.service.js';

const config = loadConfig({
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://relay:relay@localhost:5432/relay_test', REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/9',
  MAX_ATTEMPTS: '3', BACKOFF_BASE_MS: '20', REQUEST_TIMEOUT_MS: '300', SWEEP_INTERVAL_MS: '3600000', ALLOW_PRIVATE_ENDPOINTS: 'true',
});

type Hit = { path: string; headers: IncomingHttpHeaders; body: string };
let app: NestExpressApplication, db: Db, redis: Redis, queue: DeliveryQueue, base: string, receiver: Server, hook: string, key: string, keyId: string;
let hits: Hit[] = [];
let answer: (n: number) => number | 'hang' = () => 200;

const api = async (path: string, init: { method?: string; body?: unknown; key?: string; headers?: Record<string, string> } = {}) => {
  const res = await fetch(base + path, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'), body: init.body === undefined ? undefined : JSON.stringify(init.body),
    headers: { authorization: `Bearer ${init.key ?? key}`, 'content-type': 'application/json', ...init.headers },
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
};
const until = async <T>(fn: () => Promise<T | undefined | false>, ms = 8000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('Timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
};
const deliveries = async (status = '') => (await api(`/v1/deliveries${status && `?status=${status}`}`)).body as { id: string; attempts: number; lastStatus: number | null; lastError: string | null; type: string }[];

beforeAll(async () => {
  app = await createApp(config);
  db = app.get(DB); redis = app.get(REDIS); queue = app.get(QUEUE);
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await redis.flushdb();
  expect(await migrate(db)).toEqual(['001_init.sql']);
  expect(await migrate(db)).toEqual([]);
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c)).on('end', () => {
      hits.push({ path: req.url!, headers: req.headers, body });
      const a = answer(hits.length);
      if (a !== 'hang') res.writeHead(a).end();
    });
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  hook = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
});
afterAll(async () => { receiver?.closeAllConnections(); receiver?.close(); await app?.close(); });
beforeEach(async () => {
  await db.query('TRUNCATE api_keys CASCADE');
  ({ key, id: keyId } = await createApiKey(db, 'test'));
  hits = []; answer = () => 200;
});

describe('accepting events', () => {
  it('needs a valid key', async () => {
    expect((await api('/v1/events', { body: { type: 'a', payload: {} }, key: 'er_wrong' })).status).toBe(401);
  });
  it('explains a bad request', async () => {
    const r = await api('/v1/events', { body: { type: 'Order Paid', payload: 5 } });
    expect(r.status).toBe(400);
    expect(r.body.message).toHaveLength(2);
  });
  it('returns the first event when an idempotency key repeats, even at the same moment', async () => {
    await api('/v1/endpoints', { body: { url: hook } });
    const all = await Promise.all(Array.from({ length: 10 }, () => api('/v1/events', { body: { type: 'order.paid', payload: { n: 1 } }, headers: { 'idempotency-key': 'k1' } })));
    expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
    expect(all.filter((r) => !r.body.duplicate)).toHaveLength(1);
    await until(async () => (await deliveries('delivered')).length === 1);
    expect(hits).toHaveLength(1);
  });
  it('limits requests per key', async () => {
    const small = await createApiKey(db, 'small', 2);
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await api('/v1/endpoints', { key: small.key })).status);
    expect(codes).toEqual([200, 200, 429]);
  });
});

describe('delivering', () => {
  it('sends a signed webhook only to endpoints that want the type', async () => {
    const paid = (await api('/v1/endpoints', { body: { url: `${hook}/paid`, eventTypes: ['order.paid'] } })).body;
    await api('/v1/endpoints', { body: { url: `${hook}/refund`, eventTypes: ['order.refunded'] } });
    const sent = await api('/v1/events', { body: { type: 'order.paid', payload: { total: 42 } } });
    expect(sent).toMatchObject({ status: 202, body: { deliveries: 1 } });
    await until(async () => (await deliveries('delivered')).length === 1);
    expect(hits.map((h) => h.path)).toEqual(['/paid']);
    expect(JSON.parse(hits[0]!.body)).toMatchObject({ id: sent.body.id, type: 'order.paid', data: { total: 42 } });
    expect(verify(paid.secret, hits[0]!.body, hits[0]!.headers['x-relay-signature'] as string)).toBe(true);
  });
  it('retries until the endpoint recovers', async () => {
    answer = (n) => (n < 3 ? 503 : 200);
    await api('/v1/endpoints', { body: { url: hook } });
    await api('/v1/events', { body: { type: 'a', payload: {} } });
    const [d] = await until(async () => { const x = await deliveries('delivered'); return x.length === 1 && x; });
    expect(d).toMatchObject({ attempts: 3, lastStatus: 200, lastError: null });
  });
  it('parks a delivery after the last attempt, then replays it on request', async () => {
    answer = () => 500;
    await api('/v1/endpoints', { body: { url: hook } });
    await api('/v1/events', { body: { type: 'a', payload: {} } });
    const [d] = await until(async () => { const x = await deliveries('dead'); return x.length === 1 && x; });
    expect(d).toMatchObject({ attempts: 3, lastStatus: 500, lastError: 'Endpoint answered 500' });
    answer = () => 200;
    expect((await api(`/v1/deliveries/${d!.id}/replay`, { method: 'POST' })).status).toBe(202);
    await until(async () => (await deliveries('delivered')).length === 1);
    expect((await api(`/v1/deliveries/${d!.id}/replay`, { method: 'POST' })).status).toBe(404);
  });
  it('gives up on a request that hangs', async () => {
    answer = () => 'hang';
    await api('/v1/endpoints', { body: { url: hook } });
    await api('/v1/events', { body: { type: 'a', payload: {} } });
    const [d] = await until(async () => { const x = await deliveries('dead'); return x.length === 1 && x; });
    expect(d!.lastError).toBe('Timed out');
  });
  it('stops when the endpoint is removed', async () => {
    const e = (await api('/v1/endpoints', { body: { url: hook } })).body;
    expect((await api(`/v1/endpoints/${e.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await api('/v1/events', { body: { type: 'a', payload: {} } })).body.deliveries).toBe(0);
  });
});

describe('recovering', () => {
  const orphan = async (sql: string) => {
    await api('/v1/endpoints', { body: { url: hook } });
    await db.query(`WITH e AS (INSERT INTO events (api_key_id, type, payload) VALUES ($1, 'a', '{}') RETURNING id)
      INSERT INTO deliveries (event_id, endpoint_id, status, next_attempt_at, locked_until) SELECT e.id, p.id, ${sql} FROM e, endpoints p`, [keyId]);
  };
  const longAgo = "now() - interval '1 day'";
  it('delivers events that were saved but never queued', async () => {
    await orphan(`'pending', ${longAgo}, NULL`);
    expect(await app.get(WorkerService).sweep()).toBe(1);
    await until(async () => (await deliveries('delivered')).length === 1);
  });
  it('takes over from a worker that died in the middle of a request', async () => {
    await orphan(`'sending', ${longAgo}, ${longAgo}`);
    expect(await app.get(WorkerService).sweep()).toBe(1);
    await until(async () => (await deliveries('delivered')).length === 1);
  });
  it('sends once when the same attempt is handled by many workers', async () => {
    await queue.pause();
    await api('/v1/endpoints', { body: { url: hook } });
    await api('/v1/events', { body: { type: 'a', payload: {} } });
    const [d] = await deliveries();
    await Promise.all(Array.from({ length: 10 }, () => app.get(WorkerService).deliver({ deliveryId: d!.id, attempt: 0 })));
    await queue.resume();
    expect(hits).toHaveLength(1);
  });
});

describe('separation and live view', () => {
  it("never shows or replays another key's data", async () => {
    answer = () => 500;
    await api('/v1/endpoints', { body: { url: hook } });
    await api('/v1/events', { body: { type: 'a', payload: {} } });
    const [d] = await until(async () => { const x = await deliveries('dead'); return x.length === 1 && x; });
    const other = await createApiKey(db, 'other');
    expect((await api('/v1/deliveries', { key: other.key })).body).toEqual([]);
    expect((await api(`/v1/deliveries/${d!.id}/replay`, { method: 'POST', key: other.key })).status).toBe(404);
  });
  it('pushes counts over a WebSocket and closes on a wrong key', async () => {
    const open = (k: string) => new Promise<unknown>((resolve) => {
      const ws = new WebSocket(`${base.replace('http', 'ws')}/live`);
      ws.on('open', () => ws.send(JSON.stringify({ event: 'subscribe', data: { key: k } })));
      ws.on('message', (m) => { resolve(JSON.parse(String(m))); ws.close(); });
      ws.on('close', (code) => resolve(code));
    });
    expect(await open(key)).toMatchObject({ event: 'stats', data: { pending: 0, delivered: 0 } });
    expect(await open('er_wrong')).toBe(4401);
  });
  it('reports health and metrics', async () => {
    expect((await api('/health')).body).toEqual({ postgres: true, redis: true });
    expect(await (await fetch(`${base}/metrics`)).text()).toContain('relay_events_accepted_total');
  });
});
