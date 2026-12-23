/* eslint-disable prettier/prettier */
import type { ClientSession } from 'mongoose';

let txUnsupported = false;

/**
 * Runs `fn` inside ONE MongoDB transaction (`conn` = any model's `.db`) and hands it the session. Where the deployment cannot do transactions
 * (a standalone mongod: "Transaction numbers are only allowed on a replica set member…") it runs `fn(undefined)` once, without one — every write
 * in `fn` must also be correct on its own (each is a single conditional / relative update). Production Atlas supports transactions.
 * Same fallback rule as PosService.atomic.
 */
export async function runAtomic<T>(conn: any, fn: (session?: ClientSession) => Promise<T>): Promise<T> {
  if (!conn || typeof conn.transaction !== 'function' || txUnsupported) return fn(undefined);
  try {
    return await conn.transaction((session: ClientSession) => fn(session));
  } catch (e: any) {
    if (e?.code === 20 && /replica set|Transaction numbers/i.test(String(e?.message))) {
      txUnsupported = true;
      // eslint-disable-next-line no-console
      console.warn('[runAtomic] this MongoDB does not support transactions — stock writes are individually atomic but not one unit');
      return fn(undefined);
    }
    throw e;
  }
}
