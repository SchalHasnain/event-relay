import { randomBytes } from 'node:crypto';
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { assertPublicUrl } from './address.js';
import { CONFIG, type Config } from './config.js';
import { DB, type Db, inTransaction } from './db.js';
import { eventsAccepted } from './metrics.js';
import { type DeliveryQueue, QUEUE, toJob } from './queue.js';

const typeName = z.string().regex(/^[a-z0-9_]+(\.[a-z0-9_]+)*$/, 'use lower-case words joined by dots, e.g. order.paid').max(100);
export const newEvent = z.object({ type: typeName, payload: z.record(z.string(), z.unknown()) });
export const newEndpoint = z.object({ url: z.url().max(2000), eventTypes: z.array(typeName).max(50).default([]) });
export const listQuery = z.object({
  status: z.enum(['pending', 'sending', 'delivered', 'dead']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

@Injectable()
export class EventsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(QUEUE) private readonly queue: DeliveryQueue,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async addEndpoint(keyId: string, input: z.infer<typeof newEndpoint>) {
    await assertPublicUrl(input.url, this.config.ALLOW_PRIVATE_ENDPOINTS).catch((e: Error) => { throw new BadRequestException(e.message); });
    const secret = `whsec_${randomBytes(24).toString('base64url')}`;
    const { rows } = await this.db.query<{ id: string }>(
      'INSERT INTO endpoints (api_key_id, url, secret, event_types) VALUES ($1, $2, $3, $4) RETURNING id', [keyId, input.url, secret, input.eventTypes]);
    return { id: rows[0]!.id, url: input.url, eventTypes: input.eventTypes, secret };
  }

  async listEndpoints(keyId: string) {
    return (await this.db.query(
      'SELECT id, url, event_types AS "eventTypes", created_at AS "createdAt" FROM endpoints WHERE api_key_id = $1 AND active ORDER BY created_at', [keyId])).rows;
  }

  async removeEndpoint(keyId: string, id: string) {
    const { rowCount } = await this.db.query('UPDATE endpoints SET active = false WHERE id = $1 AND api_key_id = $2 AND active', [id, keyId]);
    if (!rowCount) throw new NotFoundException('No such endpoint');
  }

  /**
   * Saves the event and one delivery per matching endpoint in a single transaction, then queues them.
   * If the process dies before queueing, the sweeper finds the saved deliveries, so nothing is lost.
   */
  async accept(keyId: string, input: z.infer<typeof newEvent>, idempotencyKey?: string) {
    const result = await inTransaction(this.db, async (c) => {
      const inserted = await c.query<{ id: string }>(
        `INSERT INTO events (api_key_id, type, payload, idempotency_key) VALUES ($1, $2, $3, $4)
         ON CONFLICT (api_key_id, idempotency_key) DO NOTHING RETURNING id`, [keyId, input.type, input.payload, idempotencyKey ?? null]);
      const id = inserted.rows[0]?.id;
      if (!id) {
        const old = await c.query<{ id: string }>('SELECT id FROM events WHERE api_key_id = $1 AND idempotency_key = $2', [keyId, idempotencyKey]);
        return { id: old.rows[0]!.id, duplicate: true, deliveries: [] as string[] };
      }
      const made = await c.query<{ id: string }>(
        `INSERT INTO deliveries (event_id, endpoint_id)
         SELECT $1, id FROM endpoints WHERE api_key_id = $2 AND active AND (event_types = '{}' OR $3 = ANY(event_types)) RETURNING id`, [id, keyId, input.type]);
      return { id, duplicate: false, deliveries: made.rows.map((r) => r.id) };
    });
    if (!result.duplicate) eventsAccepted.inc();
    // The event is already safe in Postgres, so a Redis problem must not turn into an error for the caller.
    if (result.deliveries.length) await this.queue.addBulk(result.deliveries.map((d) => toJob(d, 0))).catch(() => undefined);
    return { id: result.id, duplicate: result.duplicate, deliveries: result.deliveries.length };
  }

  async listDeliveries(keyId: string, q: z.infer<typeof listQuery>) {
    return (await this.db.query(
      `SELECT d.id, e.id AS "eventId", e.type, p.url, d.status, d.attempts, d.last_status AS "lastStatus", d.last_error AS "lastError",
              d.next_attempt_at AS "nextAttemptAt", d.created_at AS "createdAt", d.delivered_at AS "deliveredAt"
       FROM deliveries d JOIN events e ON e.id = d.event_id JOIN endpoints p ON p.id = d.endpoint_id
       WHERE e.api_key_id = $1 AND ($2::text IS NULL OR d.status = $2::delivery_status)
       ORDER BY d.created_at DESC LIMIT $3`, [keyId, q.status ?? null, q.limit])).rows;
  }

  /** Gives a dead delivery a fresh set of attempts. */
  async replay(keyId: string, id: string) {
    const { rows } = await this.db.query<{ id: string }>(
      `UPDATE deliveries d SET status = 'pending', attempts = 0, next_attempt_at = now(), locked_until = NULL
       FROM events e WHERE d.id = $1 AND d.event_id = e.id AND e.api_key_id = $2 AND d.status = 'dead' RETURNING d.id`, [id, keyId]);
    if (!rows[0]) throw new NotFoundException('No dead delivery with that id');
    await this.queue.add('deliver', { deliveryId: id, attempt: 0 }, toJob(id, 0).opts).catch(() => undefined);
    return { id, status: 'pending' };
  }

  async stats(keyId: string) {
    const { rows } = await this.db.query<{ status: string; n: number }>(
      `SELECT d.status, count(*)::int AS n FROM deliveries d JOIN events e ON e.id = d.event_id WHERE e.api_key_id = $1 GROUP BY 1`, [keyId]);
    const last = await this.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM deliveries d JOIN events e ON e.id = d.event_id WHERE e.api_key_id = $1 AND d.delivered_at > now() - interval '1 minute'`, [keyId]);
    return { pending: 0, sending: 0, delivered: 0, dead: 0, ...Object.fromEntries(rows.map((r) => [r.status, r.n])), deliveredLastMinute: last.rows[0]!.n };
  }
}
