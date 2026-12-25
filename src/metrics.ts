import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export const registry = new Registry();
collectDefaultMetrics({ register: registry });
export const eventsAccepted = new Counter({ name: 'relay_events_accepted_total', help: 'Events accepted', registers: [registry] });
export const attempts = new Counter({ name: 'relay_delivery_attempts_total', help: 'Delivery attempts by result', labelNames: ['result'] as const, registers: [registry] });
export const attemptSeconds = new Histogram({
  name: 'relay_delivery_attempt_seconds', help: 'Time taken by one webhook request',
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10], registers: [registry],
});
