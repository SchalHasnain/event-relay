import { createHmac, timingSafeEqual } from 'node:crypto';

const mac = (secret: string, timestamp: number, body: string) =>
  createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

/** Header value in the form `t=1700000000,v1=<hex>`. The timestamp is signed too, so old requests can't be replayed. */
export const sign = (secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)) =>
  `t=${timestamp},v1=${mac(secret, timestamp, body)}`;

/** What a receiver runs. Returns false for a bad signature or one older than `toleranceSeconds`. */
export function verify(secret: string, body: string, header: string, toleranceSeconds = 300, now = Date.now() / 1000): boolean {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header);
  if (!m) return false;
  const timestamp = Number(m[1]);
  if (Math.abs(now - timestamp) > toleranceSeconds) return false;
  return timingSafeEqual(Buffer.from(m[2]!, 'hex'), Buffer.from(mac(secret, timestamp, body), 'hex'));
}
