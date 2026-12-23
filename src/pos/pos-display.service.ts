/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable } from '@nestjs/common';
import { RedisService } from '@/redis/redis.service';

const TTL_S = 6 * 3600;
const MAX_BYTES = 16 * 1024;
const POLL_MS = 400;
export const MAX_WAIT_MS = 20_000;

/**
 * L4 — server relay for the customer-facing display, used when the till and the display cannot reach each other on the LAN.
 * The till PUTs the newest display state (a JSON string the till built: item names, quantities, totals, payment QR, branding — nothing else);
 * the display long-polls for anything newer than the `seq` it has. One slot per (store, pair id) in Redis, 6 h TTL; nothing is kept in the database.
 * A late, older state never overwrites a newer one. Both sides are the store's own devices (device token / owner login) — never public.
 */
@Injectable()
export class PosDisplayService {
  constructor(private readonly redis: RedisService) {}

  static key(storeId: string, pairId: string) { return `posdisplay:${storeId}:${pairId}`; }
  static pairId(v: any): string {
    const p = String(v ?? '');
    if (!/^\d{6}$/.test(p)) throw new BadRequestException({ code: 'DISPLAY_PAIR_INVALID', message: 'The pairing code is 6 digits.' });
    return p;
  }
  static seqOf(raw: string | null): number {
    if (!raw) return 0;
    try { const n = JSON.parse(raw)?.seq; return Number.isFinite(n) ? n : 0; } catch { return 0; }
  }

  async publish(storeId: string, pair: any, state: any) {
    const pairId = PosDisplayService.pairId(pair);
    if (typeof state !== 'string' || !state || Buffer.byteLength(state) > MAX_BYTES) throw new BadRequestException({ code: 'DISPLAY_STATE_INVALID', message: 'Send the display state as a JSON string up to 16 KB.' });
    let parsed: any;
    try { parsed = JSON.parse(state); } catch { throw new BadRequestException({ code: 'DISPLAY_STATE_INVALID', message: 'The display state is not valid JSON.' }); }
    if (!parsed || typeof parsed !== 'object' || parsed.v !== 1 || !Number.isFinite(parsed.seq)) throw new BadRequestException({ code: 'DISPLAY_STATE_INVALID', message: 'Unknown display state.' });
    const key = PosDisplayService.key(storeId, pairId);
    if (PosDisplayService.seqOf(await this.redis.get(key)) > parsed.seq && parsed.seq !== 1) return { success: true, data: { accepted: false } }; // older than what is stored (seq 1 = a restarted till)
    await this.redis.set(key, state, TTL_S);
    return { success: true, data: { accepted: true } };
  }

  /** Returns the newest state when its seq is above `since`; otherwise waits up to `waitMs` (default 15 s) for one. `state: null` = nothing new. */
  async poll(storeId: string, pair: any, since: any, waitMs?: number, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))) {
    const pairId = PosDisplayService.pairId(pair);
    const after = Number.isFinite(parseInt(since)) ? parseInt(since) : 0;
    const budget = Math.min(MAX_WAIT_MS, Math.max(0, Number.isFinite(Number(waitMs)) ? Number(waitMs) : 15_000));
    const key = PosDisplayService.key(storeId, pairId);
    const end = Date.now() + budget;
    for (;;) {
      const raw = await this.redis.get(key);
      const seq = PosDisplayService.seqOf(raw);
      if (raw && (seq > after || (after > 0 && seq < after))) return { success: true, data: { state: raw } }; // seq below `after`: the till restarted — send it
      if (Date.now() >= end) return { success: true, data: { state: null } };
      await sleep(POLL_MS);
    }
  }
}
