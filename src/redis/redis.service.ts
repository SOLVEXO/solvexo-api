import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { createClient, RedisClientType } from 'redis';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private client: RedisClientType;
  private _isConnected = false;

  constructor() {
    const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
    this.client = createClient({ url: redisUrl });
    this.client.on('error', (err) => {
      console.error('Redis Client Error', err);
      this._isConnected = false;
    });
    // node-redis reconnects on its own — the flag must follow, or every cron / JWT check stays disabled forever.
    this.client.on('ready', () => { this._isConnected = true; });
    this.client.on('end', () => { this._isConnected = false; });
  }

  async onModuleInit() {
    try {
      await this.client.connect();
      this._isConnected = true;
      console.log('[RedisService] Redis connected');
    } catch (err) {
      this._isConnected = false;
      console.error('[RedisService] Redis connection failed:', err);
    }
  }

  async onModuleDestroy() {
    await this.client.quit();
    this._isConnected = false;
    console.log('[RedisService] Redis disconnected');
  }

  get isConnected(): boolean {
    return this._isConnected;
  }

  async set(key: string, value: string, ttl: number): Promise<void> {
    if (!this._isConnected) return;
    await this.client.set(key, value, { EX: ttl });
  }

  async get(key: string): Promise<string | null> {
    if (!this._isConnected) return null;
    return await this.client.get(key);
  }

  /** Atomic read-and-delete — a one-time code can be redeemed by exactly one caller. */
  async getDel(key: string): Promise<string | null> {
    if (!this._isConnected) return null;
    return await this.client.getDel(key);
  }

  async del(key: string): Promise<void> {
    if (!this._isConnected) return;
    await this.client.del(key);
  }

  async decr(key: string): Promise<void> {
    if (!this._isConnected) return;
    const n = await this.client.decr(key);
    if (n <= 0) await this.client.del(key);
  }

  async incrWithTtl(key: string, ttl: number): Promise<number> {
    if (!this._isConnected) return 0;
    const count = await this.client.incr(key);
    if (count === 1) {
      await this.client.expire(key, ttl);
    }
    return count;
  }

  /** One hit of a fixed-window counter (used by the shared rate limiter): returns the count and the milliseconds left in the window. */
  async throttleHit(key: string, ttlMs: number): Promise<{ hits: number; ttlMs: number }> {
    const [hits, pttl] = (await this.client.multi().incr(key).pTTL(key).exec()) as unknown as [number, number];
    let left = pttl;
    if (hits === 1 || left < 0) {
      await this.client.pExpire(key, ttlMs); // first hit (or a key that lost its expiry): start the window
      left = ttlMs;
    }
    return { hits, ttlMs: left };
  }

  async withLock(
    lockKey: string,
    ttlMs: number,
    fn: () => Promise<void>,
  ): Promise<'ran' | 'lock_not_acquired'> {
    if (!this._isConnected) return 'lock_not_acquired';
    const ttlSeconds = Math.ceil(ttlMs / 1000);
    // Unique owner token: a lock that expired under a slow job must not be
    // released by that job after another instance took it over.
    const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const acquired = await this.client.set(lockKey, token, {
      NX: true,
      EX: ttlSeconds,
    });
    if (!acquired) return 'lock_not_acquired';
    try {
      await fn();
      return 'ran';
    } finally {
      try {
        await this.client.eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
          { keys: [lockKey], arguments: [token] },
        );
      } catch {
        /* lock expires by TTL anyway */
      }
    }
  }
}
