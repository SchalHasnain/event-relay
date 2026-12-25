import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

export const DB = Symbol('DB');
export type Db = pg.Pool;
export const createDb = (url: string): Db => new pg.Pool({ connectionString: url, max: 20 });

/** Runs `fn` in a transaction; any throw rolls it back. */
export async function inTransaction<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

/** Applies new files from /migrations in name order. An advisory lock stops two instances racing. */
export async function migrate(db: Db, dir = new URL('../migrations/', import.meta.url)): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  return inTransaction(db, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(727274)');
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await c.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const applied: string[] = [];
    for (const f of files) {
      if (done.has(f)) continue;
      await c.query(await readFile(new URL(f, dir), 'utf8'));
      await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
      applied.push(f);
    }
    return applied;
  });
}
