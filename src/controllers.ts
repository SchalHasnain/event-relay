import { BadRequestException, Body, Controller, Delete, Get, Header, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query, Req, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { z } from 'zod';
import { ApiKeyGuard, type AuthedRequest } from './auth.js';
import { DB, type Db } from './db.js';
import { EventsService, listQuery, newEndpoint, newEvent } from './events.service.js';
import { registry } from './metrics.js';
import { REDIS } from './queue.js';

function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const r = schema.safeParse(value);
  if (!r.success) throw new BadRequestException(r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`));
  return r.data;
}

@Controller('v1')
@UseGuards(ApiKeyGuard)
export class ApiController {
  constructor(@Inject(EventsService) private readonly events: EventsService) {}

  @Post('events') @HttpCode(202)
  accept(@Req() req: AuthedRequest, @Body() body: unknown, @Headers('idempotency-key') key?: string) {
    if (key !== undefined && (key.length < 1 || key.length > 200)) throw new BadRequestException('Idempotency-Key must be 1 to 200 characters');
    return this.events.accept(req.apiKey.id, parse(newEvent, body), key);
  }

  @Post('endpoints')
  addEndpoint(@Req() req: AuthedRequest, @Body() body: unknown) { return this.events.addEndpoint(req.apiKey.id, parse(newEndpoint, body)); }

  @Get('endpoints')
  endpoints(@Req() req: AuthedRequest) { return this.events.listEndpoints(req.apiKey.id); }

  @Delete('endpoints/:id') @HttpCode(204)
  removeEndpoint(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) { return this.events.removeEndpoint(req.apiKey.id, id); }

  @Get('deliveries')
  deliveries(@Req() req: AuthedRequest, @Query() query: unknown) { return this.events.listDeliveries(req.apiKey.id, parse(listQuery, query)); }

  @Post('deliveries/:id/replay') @HttpCode(202)
  replay(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) { return this.events.replay(req.apiKey.id, id); }
}

@Controller()
export class OpsController {
  constructor(@Inject(DB) private readonly db: Db, @Inject(REDIS) private readonly redis: Redis) {}

  @Get('health')
  async health() {
    const up = async (p: Promise<unknown>) => Promise.race([p.then(() => true, () => false), new Promise<false>((r) => setTimeout(() => r(false), 2000).unref())]);
    const [postgres, redis] = await Promise.all([up(this.db.query('SELECT 1')), up(this.redis.ping())]);
    if (!postgres || !redis) throw new ServiceUnavailableException({ postgres, redis });
    return { postgres, redis };
  }

  @Get('metrics') @Header('content-type', registry.contentType)
  metrics() { return registry.metrics(); }
}
