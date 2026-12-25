import { Inject, type BeforeApplicationShutdown } from '@nestjs/common';
import { type OnGatewayDisconnect, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import type { WebSocket } from 'ws';
import { findApiKey } from './auth.js';
import { DB, type Db } from './db.js';
import { EventsService } from './events.service.js';

/** Sends live counts once a second. The key comes in the first message, so it never appears in a URL or a log. */
@WebSocketGateway({ path: '/live' })
export class LiveGateway implements OnGatewayDisconnect, BeforeApplicationShutdown {
  private readonly timers = new Map<WebSocket, NodeJS.Timeout>();
  constructor(@Inject(DB) private readonly db: Db, @Inject(EventsService) private readonly events: EventsService) {}

  @SubscribeMessage('subscribe')
  async subscribe(client: WebSocket, data: { key?: unknown }) {
    const key = await findApiKey(this.db, typeof data?.key === 'string' ? data.key : undefined);
    if (!key) return client.close(4401, 'Unknown API key');
    const push = async () => {
      const stats = await this.events.stats(key.id).catch(() => null);
      if (stats && client.readyState === client.OPEN) client.send(JSON.stringify({ event: 'stats', data: stats }));
    };
    this.handleDisconnect(client);
    await push();
    if (client.readyState === client.OPEN) this.timers.set(client, setInterval(() => void push(), 1000));
  }

  handleDisconnect(client: WebSocket) {
    clearInterval(this.timers.get(client));
    this.timers.delete(client);
  }

  beforeApplicationShutdown() { for (const t of this.timers.values()) clearInterval(t); }
}
