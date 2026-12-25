# event-relay

A webhook delivery service. Your app sends it one event; it delivers signed webhooks to every endpoint that asked for that type, retries failures, and keeps the ones that never succeed so you can replay them.

NestJS, TypeScript, PostgreSQL, Redis (BullMQ), React.

![Dashboard with delivery counts and a list of recent deliveries](docs/dashboard.png)

## Run it

```bash
docker compose up --build -d
docker compose exec app node dist/create-key.js demo   # prints an API key once
```

Open http://localhost:3000 for the dashboard, then send something:

```bash
KEY=er_...
curl localhost:3000/v1/endpoints -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"url":"https://example.com/hooks","eventTypes":["order.paid"]}'

curl localhost:3000/v1/events -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -H 'idempotency-key: order-1001-paid' -d '{"type":"order.paid","payload":{"orderId":1001}}'
```

## How it works

```
POST /v1/events ──► Postgres (event + one delivery per endpoint, one transaction)
                        │
                        ├──► Redis queue ──► worker ──► signed POST to the endpoint
                        │                      │
                        │                      ├─ 2xx: delivered
                        │                      ├─ anything else: retry with backoff
                        │                      └─ last attempt failed: dead, can be replayed
                        └──► sweeper: re-queues anything whose job went missing
```

**Postgres is the source of truth and Redis only wakes the worker.** The API answers `202` once the event is committed. If the process dies before the job is queued, or Redis loses its data, a sweeper finds the saved delivery and queues it again.

**One worker per attempt.** A worker claims a delivery with a single `UPDATE ... WHERE status = 'pending' AND attempts = n`. Duplicate jobs match no row and do nothing. The claim has a time limit, so a delivery held by a crashed worker is picked up again.

**Delivery is at least once.** If a worker dies after the endpoint answered but before the result was saved, the webhook is sent again. Receivers should ignore event ids they have already handled.

**Retries** use exponential backoff with jitter, so an endpoint coming back from an outage isn't hit by every failed delivery at the same moment.

**Signatures** are HMAC-SHA256 over the timestamp and the body. Receivers reject old timestamps, which stops a captured request from being replayed. `src/signature.ts` exports the `verify` function a receiver needs.

**Webhook URLs are untrusted.** They must be https and resolve to a public address, which is checked when the endpoint is added and before every attempt. Redirects are not followed.

## API

| | |
|---|---|
| `POST /v1/events` | Accept an event. Optional `Idempotency-Key` header. |
| `POST /v1/endpoints` | Add an endpoint. Returns its signing secret once. |
| `GET /v1/endpoints`, `DELETE /v1/endpoints/:id` | List or remove endpoints. |
| `GET /v1/deliveries?status=dead&limit=25` | Recent deliveries. |
| `POST /v1/deliveries/:id/replay` | Give a dead delivery a fresh set of attempts. |
| `WS /live` | Live counts; send `{"event":"subscribe","data":{"key":"er_..."}}` first. |
| `GET /health`, `GET /metrics` | Health check and Prometheus metrics. |

Each key has its own rate limit, reported in `RateLimit-*` headers.

## Performance

Measured with `npm run load`: 20,000 events, 50 connections, one Node process, three runs. The load generator, the receiver, Postgres and Redis all shared the same 2-core 2.3 GHz virtual machine.

| | |
|---|---|
| Accepted | 614–633 events/s |
| Delivered | 471–495 webhooks/s (about 28,000 a minute) |
| Accept latency | p50 75–79 ms, p99 129–143 ms |
| Lost | 0 |

At this rate events arrive faster than they are delivered, so a backlog builds up and drains after the burst. I also killed the process with `SIGKILL` while it was accepting 5,000 events and restarted it: every accepted event was delivered.

## Tests

```bash
npm install
docker compose up -d --wait postgres redis
docker compose exec postgres createdb -U relay relay_test
npm test
```

The tests run the real app against real Postgres and Redis with a local HTTP receiver. They cover concurrent requests with one idempotency key, retry and recovery, timeouts, dead deliveries and replay, a crashed worker, duplicate jobs, and separation between API keys. The test database is wiped on every run.

## Known limits

- The address check and the request resolve DNS separately, so a hostile DNS server could change its answer in between. Pinning the resolved address, or an egress proxy, would close that gap.
- Signing secrets are stored in plain text because they are needed to sign. In production they should be encrypted with a key from a secrets manager.
- Order is not guaranteed.
- Old events are never deleted. A real deployment needs a retention job.
- `/metrics` and `/health` are open; keep them on a private network.
