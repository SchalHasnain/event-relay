import { z } from 'zod';

const schema = z.object({
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().default('postgres://relay:relay@localhost:5432/relay'),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  /** Total tries for one delivery before it is parked as "dead". */
  MAX_ATTEMPTS: z.coerce.number().int().min(1).default(6),
  /** First retry delay; doubles each time, up to an hour, with jitter. */
  BACKOFF_BASE_MS: z.coerce.number().int().min(1).default(2_000),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().min(100).default(10_000),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).default(20),
  SWEEP_INTERVAL_MS: z.coerce.number().int().min(100).default(15_000),
  /** Only for local development and tests: lets webhooks go to private addresses. */
  ALLOW_PRIVATE_ENDPOINTS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
});

export type Config = z.infer<typeof schema>;
export const loadConfig = (env: Record<string, string | undefined> = process.env): Config => schema.parse(env);
export const CONFIG = Symbol('CONFIG');
