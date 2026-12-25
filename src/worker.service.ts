import { Inject, Injectable, Logger, type BeforeApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { Worker } from 'bullmq';
import { assertPublicUrl } from './address.js';
import { backoffMs } from './backoff.js';
import { CONFIG, type Config } from './config.js';
import { DB, type Db } from './db.js';
import { attemptSeconds, attempts } from './metrics.js';
import { connectionFrom, type DeliveryQueue, type Job, QUEUE, QUEUE_NAME, toJob } from './queue.js';
import { sign } from './signature.js';

type Claimed = { id: string; attempts: number; eventId: string; type: string; payload: unknown; eventCreatedAt: Date; url: string; secret: string; active: boolean };

@Injectable()
export class WorkerService implements OnModuleInit, BeforeApplicationShutdown {
  private readonly log = new Logger('Worker');
  private worker?: Worker<Job>;
  private sweeper?: NodeJS.Timeout;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(QUEUE) private readonly queue: DeliveryQueue,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    this.worker = new Worker<Job>(QUEUE_NAME, (job) => this.deliver(job.data), {
      connection: connectionFrom(this.config.REDIS_URL), concurrency: this.config.WORKER_CONCURRENCY,
    });
    this.worker.on('error', (e) => this.log.error(e.message));
    this.sweeper = setInterval(() => void this.sweep().catch((e: Error) => this.log.error(`Sweep failed: ${e.message}`)), this.config.SWEEP_INTERVAL_MS);
  }

  /** Lets requests in flight finish before the process exits. */
  async beforeApplicationShutdown() {
    clearInterval(this.sweeper);
    await this.worker?.close();
  }

  /** Re-queues deliveries whose job went missing: Redis was down or wiped, or a worker died in the middle of a request. */
  async sweep(): Promise<number> {
    const { rows } = await this.db.query<{ id: string; attempts: number }>(
      `UPDATE deliveries SET status = 'pending', locked_until = NULL
       WHERE id IN (
         SELECT id FROM deliveries
         WHERE (status = 'pending' AND next_attempt_at < now() - make_interval(secs => $1)) OR (status = 'sending' AND locked_until < now())
         ORDER BY next_attempt_at LIMIT 500 FOR UPDATE SKIP LOCKED)
       RETURNING id, attempts`, [this.config.SWEEP_INTERVAL_MS / 1000]);
    if (rows.length) await this.queue.addBulk(rows.map((r) => toJob(r.id, r.attempts)));
    return rows.length;
  }

  /** Only one worker can move a given attempt from pending to sending, so a duplicate job finds nothing to do. */
  private async claim({ deliveryId, attempt }: Job): Promise<Claimed | undefined> {
    const { rows } = await this.db.query<Claimed>(
      `UPDATE deliveries d SET status = 'sending', locked_until = now() + make_interval(secs => $3)
       FROM events e, endpoints p
       WHERE d.id = $1 AND d.attempts = $2 AND d.status = 'pending' AND e.id = d.event_id AND p.id = d.endpoint_id
       RETURNING d.id, d.attempts, e.id AS "eventId", e.type, e.payload, e.created_at AS "eventCreatedAt", p.url, p.secret, p.active`,
      [deliveryId, attempt, (this.config.REQUEST_TIMEOUT_MS * 2) / 1000]);
    return rows[0];
  }

  async deliver(job: Job): Promise<void> {
    const d = await this.claim(job);
    if (!d) return;
    if (!d.active) return this.finish(d, 'dead', null, 'Endpoint was removed');

    const stop = attemptSeconds.startTimer();
    let status: number | null = null;
    let error: string | null = null;
    try {
      await assertPublicUrl(d.url, this.config.ALLOW_PRIVATE_ENDPOINTS);
      status = await this.send(d);
      if (status < 200 || status > 299) error = `Endpoint answered ${status}`;
    } catch (e) {
      error = e instanceof Error ? (e.name === 'TimeoutError' ? 'Timed out' : (e.cause instanceof Error ? e.cause.message : e.message)) : String(e);
    }
    stop();

    if (!error) return this.finish(d, 'delivered', status, null);
    if (d.attempts + 1 >= this.config.MAX_ATTEMPTS) return this.finish(d, 'dead', status, error);
    await this.retryLater(d, status, error);
  }

  private async send(d: Claimed): Promise<number> {
    const body = JSON.stringify({ id: d.eventId, type: d.type, createdAt: d.eventCreatedAt, data: d.payload });
    const res = await fetch(d.url, {
      method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(this.config.REQUEST_TIMEOUT_MS),
      headers: { 'content-type': 'application/json', 'user-agent': 'event-relay/0.1', 'x-relay-event': d.eventId, 'x-relay-signature': sign(d.secret, body) },
    });
    await res.body?.cancel();
    return res.status;
  }

  private async finish(d: Claimed, result: 'delivered' | 'dead', status: number | null, error: string | null) {
    attempts.inc({ result });
    await this.db.query(
      `UPDATE deliveries SET status = $2::delivery_status, attempts = attempts + 1, locked_until = NULL, last_status = $3, last_error = $4,
              delivered_at = CASE WHEN $2 = 'delivered' THEN now() END WHERE id = $1 AND status = 'sending' AND attempts = $5`, [d.id, result, status, error, d.attempts]);
  }

  private async retryLater(d: Claimed, status: number | null, error: string) {
    attempts.inc({ result: 'retry' });
    const delay = backoffMs(d.attempts + 1, this.config.BACKOFF_BASE_MS);
    await this.db.query(
      `UPDATE deliveries SET status = 'pending', attempts = attempts + 1, locked_until = NULL, last_status = $2, last_error = $3,
              next_attempt_at = now() + make_interval(secs => $4) WHERE id = $1 AND status = 'sending' AND attempts = $5`, [d.id, status, error, delay / 1000, d.attempts]);
    const next = toJob(d.id, d.attempts + 1, delay);
    await this.queue.add(next.name, next.data, next.opts);
  }
}
