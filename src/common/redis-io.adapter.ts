import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import { Logger } from '@nestjs/common';
import type { ServerOptions } from 'socket.io';

/**
 * Socket.io over Redis pub/sub, so several API copies share rooms and events (a buyer on copy A reaches a seller on
 * copy B; presence counts are cluster-wide). Off with SOCKET_REDIS_ADAPTER=off, and it falls back to the normal
 * single-copy adapter when Redis is not configured or cannot be reached.
 */
export class RedisIoAdapter extends IoAdapter {
  private readonly redisLogger = new Logger(RedisIoAdapter.name);
  private adapterConstructor?: ReturnType<typeof createAdapter>;

  async connectToRedis(): Promise<void> {
    const url = process.env.REDIS_URL;
    if (!url || process.env.SOCKET_REDIS_ADAPTER === 'off') return;
    const pub = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: null, enableOfflineQueue: false });
    const sub = pub.duplicate();
    pub.on('error', (e) => this.redisLogger.warn(`Socket Redis pub error: ${e?.message}`));
    sub.on('error', (e) => this.redisLogger.warn(`Socket Redis sub error: ${e?.message}`));
    try {
      await Promise.all([pub.connect(), sub.connect()]);
      this.adapterConstructor = createAdapter(pub, sub);
    } catch (err: any) {
      this.redisLogger.warn(`Socket.io Redis adapter not used: ${err?.message ?? err}`);
      pub.disconnect();
      sub.disconnect();
    }
  }

  createIOServer(port: number, options?: ServerOptions) {
    const server = super.createIOServer(port, options);
    if (this.adapterConstructor) server.adapter(this.adapterConstructor);
    return server;
  }
}
