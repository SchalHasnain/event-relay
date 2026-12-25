import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

export const REDIS = Symbol('REDIS');
export const QUEUE = Symbol('QUEUE');
export const QUEUE_NAME = 'deliveries';
export type Job = { deliveryId: string; attempt: number };
export type DeliveryQueue = Queue<Job>;

export const createRedis = (url: string) => new Redis(url, { maxRetriesPerRequest: null });
export const connectionFrom = (url: string) => ({ url, maxRetriesPerRequest: null });
export const createQueue = (url: string): DeliveryQueue => new Queue<Job>(QUEUE_NAME, { connection: connectionFrom(url) });

/**
 * Postgres is the source of truth; a job is only a wake-up call. The job id names the delivery and the attempt,
 * so queueing the same attempt twice (for example from the sweeper) does nothing.
 */
export const toJob = (deliveryId: string, attempt: number, delay = 0) => ({
  name: 'deliver', data: { deliveryId, attempt },
  opts: { jobId: `${deliveryId}-${attempt}`, delay, removeOnComplete: true, removeOnFail: true },
});
