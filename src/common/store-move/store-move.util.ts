/* eslint-disable prettier/prettier */
/**
 * Bookkeeping shared by the store moves (Move from Shopify, Move from WooCommerce): per-step progress, the capped
 * problems list, the step counter the importers tick, and the Sales Ops list row. Pure helpers over the move's own
 * Mongo document; each move keeps its own collection.
 */
import { Model } from 'mongoose';

/** Most problems kept on a move (the latest ones). */
export const MAX_PROBLEMS = 500;
/** A move that is queued/running but has written nothing for this long is flagged as stuck in the Sales Ops list. */
export const STUCK_AFTER_MS = 20 * 60_000;

export interface StepPatch { status?: string; seen?: number; created?: number; updated?: number; failed?: number; note?: string | null }

/** Every step reset to pending (the start of a run). */
export function freshSteps(steps: readonly string[]): Record<string, { status: 'pending'; seen: 0; created: 0; updated: 0; failed: 0; note: null }> {
  const out: Record<string, any> = {};
  for (const s of steps) out[s] = { status: 'pending', seen: 0, created: 0, updated: 0, failed: 0, note: null };
  return out;
}

/** Saves a step's progress fields (only those given). */
export function stepProgressWriter(migrations: Model<any>, storeId: string) {
  return async (step: string, patch: StepPatch | Record<string, unknown>) => {
    const set: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) set[`steps.${step}.${k}`] = v;
    await migrations.updateOne({ storeId }, { $set: set });
  };
}

/** Adds one problem to the move (the list keeps the latest MAX_PROBLEMS). */
export function problemWriter(migrations: Model<any>, storeId: string) {
  return async (step: string, ref: string, message: string) => {
    await migrations.updateOne({ storeId }, { $push: { problems: { $each: [{ step, ref: String(ref).slice(0, 200), message: String(message).slice(0, 300) }], $slice: -MAX_PROBLEMS } } });
  };
}

/** Counts for one step, saved every 25 records. */
export function stepCounter<S extends string>(progress: (step: S, patch: StepPatch) => Promise<void>, step: S) {
  const c = { seen: 0, created: 0, updated: 0, failed: 0 };
  let sinceSave = 0;
  return {
    c,
    async tick(outcome: 'created' | 'updated' | 'failed' | 'skipped') {
      c.seen++;
      if (outcome !== 'skipped') c[outcome]++;
      if (++sinceSave >= 25) { sinceSave = 0; await progress(step, { ...c }); }
    },
    flush: () => progress(step, { ...c }),
  };
}

/** The importer-facing text of an error (a Nest exception's own message when there is one). */
export const errText = (e: any) => String(e?.response?.message ?? e?.message ?? e ?? 'failed').slice(0, 300);

/** The parts of a Sales Ops list row every move has: status, stuck flag, who started it, totals. */
export function moveListCommon(x: any) {
  const steps: Record<string, any> = x.steps ?? {};
  const sum = (k: string): number => Object.values(steps).reduce((t: number, st: any) => t + (Number(st?.[k]) || 0), 0);
  const running = ['queued', 'running'].includes(x.status);
  return {
    status: x.status,
    // Running but nothing written for a while: worth a look (the source slow, or the worker stopped).
    stuck: running && x.updatedAt && Date.now() - new Date(x.updatedAt).getTime() > STUCK_AFTER_MS,
    startedAt: x.startedAt, finishedAt: x.finishedAt, updatedAt: x.updatedAt,
    startedBy: x.startedBy ? { kind: x.startedBy.kind, name: x.startedBy.name ?? null } : null,
    brought: sum('created') + sum('updated'),
    notBrought: sum('failed'),
    problems: (x.problems ?? []).length,
    invites: x.invites ? { status: x.invites.status, sent: x.invites.sent, total: x.invites.total } : null,
    caughtUpAt: x.syncedFrom ?? null,
    error: x.error ?? null,
  };
}

/** Who runs a move: the store's own seller, or an admin (Sales Ops / onboarding) acting for it. */
export type MoveActor = { kind: 'seller'; sellerId: string; name?: string } | { kind: 'admin'; adminId: string; name?: string };

export const startedByOf = (actor: MoveActor) => (actor.kind === 'seller' ? { kind: 'seller' as const, id: actor.sellerId, name: actor.name } : { kind: 'admin' as const, id: actor.adminId, name: actor.name });
