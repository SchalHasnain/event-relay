import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type DynamicModule, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import type { Redis } from 'ioredis';
import { ApiKeyGuard } from './auth.js';
import { CONFIG, type Config } from './config.js';
import { ApiController, OpsController } from './controllers.js';
import { createDb, DB, type Db } from './db.js';
import { EventsService } from './events.service.js';
import { LiveGateway } from './live.gateway.js';
import { createQueue, createRedis, type DeliveryQueue, QUEUE, REDIS } from './queue.js';
import { WorkerService } from './worker.service.js';

/** Closes shared connections. The worker stops in the earlier beforeApplicationShutdown step, so nothing is using them by now. */
@Module({})
class ConnectionsModule implements OnApplicationShutdown {
  constructor(@Inject(DB) private readonly db: Db, @Inject(REDIS) private readonly redis: Redis, @Inject(QUEUE) private readonly queue: DeliveryQueue) {}
  static forRoot(config: Config): DynamicModule {
    const providers = [
      { provide: CONFIG, useValue: config },
      { provide: DB, useFactory: () => createDb(config.DATABASE_URL) },
      { provide: REDIS, useFactory: () => createRedis(config.REDIS_URL) },
      { provide: QUEUE, useFactory: () => createQueue(config.REDIS_URL) },
    ];
    return { module: ConnectionsModule, global: true, providers, exports: [CONFIG, DB, REDIS, QUEUE] };
  }
  async onApplicationShutdown() {
    await this.queue.close();
    this.redis.disconnect();
    await this.db.end();
  }
}

@Module({})
export class AppModule {
  static forRoot(config: Config): DynamicModule {
    return {
      module: AppModule, imports: [ConnectionsModule.forRoot(config)], controllers: [ApiController, OpsController],
      providers: [ApiKeyGuard, EventsService, WorkerService, LiveGateway],
    };
  }
}

export async function createApp(config: Config) {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config), { logger: ['error', 'warn', 'log'] });
  app.useBodyParser('json', { limit: '256kb' });
  app.useWebSocketAdapter(new WsAdapter(app));
  const dashboard = fileURLToPath(new URL('../dashboard/dist', import.meta.url));
  if (existsSync(dashboard)) app.useStaticAssets(dashboard);
  app.enableShutdownHooks();
  return app;
}
