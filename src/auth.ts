import { createHash, randomBytes } from 'node:crypto';
import { type CanActivate, type ExecutionContext, HttpException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Redis } from 'ioredis';
import { DB, type Db } from './db.js';
import { REDIS } from './queue.js';

export type ApiKey = { id: string; name: string; rate_per_minute: number };
export type AuthedRequest = Request & { apiKey: ApiKey };

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export async function createApiKey(db: Db, name: string, ratePerMinute = 6000) {
  const key = `er_${randomBytes(24).toString('base64url')}`;
  const { rows } = await db.query<{ id: string }>(
    'INSERT INTO api_keys (name, key_hash, rate_per_minute) VALUES ($1, $2, $3) RETURNING id', [name, sha256(key), ratePerMinute]);
  return { id: rows[0]!.id, key };
}

export async function findApiKey(db: Db, key: string | undefined): Promise<ApiKey | null> {
  if (!key) return null;
  const { rows } = await db.query<ApiKey>('SELECT id, name, rate_per_minute FROM api_keys WHERE key_hash = $1', [sha256(key)]);
  return rows[0] ?? null;
}

/** INCR and EXPIRE together, so a crash between them can't leave a counter that never resets. */
const HIT = `local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], 60) end
return {n, redis.call('TTL', KEYS[1])}`;

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(@Inject(DB) private readonly db: Db, @Inject(REDIS) private readonly redis: Redis) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const res = ctx.switchToHttp().getResponse<Response>();
    const apiKey = await findApiKey(this.db, req.header('authorization')?.replace(/^Bearer\s+/i, ''));
    if (!apiKey) throw new UnauthorizedException('Missing or unknown API key');

    const [used, ttl] = (await this.redis.eval(HIT, 1, `rate:${apiKey.id}`)) as [number, number];
    res.setHeader('RateLimit-Limit', apiKey.rate_per_minute);
    res.setHeader('RateLimit-Remaining', Math.max(0, apiKey.rate_per_minute - used));
    res.setHeader('RateLimit-Reset', ttl);
    if (used > apiKey.rate_per_minute) {
      res.setHeader('Retry-After', ttl);
      throw new HttpException('Rate limit exceeded', 429);
    }
    req.apiKey = apiKey;
    return true;
  }
}
