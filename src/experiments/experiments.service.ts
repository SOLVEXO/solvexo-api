/* eslint-disable prettier/prettier */
import { setRolloutResolver, type VisitorOverrides } from '../common/rollout-context';
import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { EntitlementsService } from '../platform-plans/entitlements.service';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { DatabaseService } from '../database/databaseservice';
import { Experiment, ExperimentDocument } from './experiment.schema';
import { RolloutChangesService } from './rollout-changes.service';
import { MAX_EXPERIMENTS_PER_STORE, MAX_RUNNING, VariantCounts, assignVariant, isAnalyticsId, validateExperiment, verdict, defaultEnd, scheduleProblem, winnerAtEnd, metricsOf } from './experiments.util';
import { signRolloutPreviewToken, verifyRolloutPreviewToken, ROLLOUT_PREVIEW_MS } from '../common/rollout-preview-token.util';
import { storefrontOrigin } from '../common/storefront-origin.util';

type Actor = { id: string; role: string };
const isOid = (v: unknown) => typeof v === 'string' && Types.ObjectId.isValid(v);

export interface Assignment {
  experimentId: string;
  kind: 'section' | 'theme_settings';
  sectionId: string | null;
  /** 'a' / 'b' for a running test (the visitor's exposure is reported); 'winner' = the applied winner, shown to everyone. */
  variant: 'a' | 'b' | 'winner';
  overrides: Record<string, string | number | boolean>;
  /** Theme test, version B: the installed theme this visitor sees. */
  themeId?: string | null;
}

@Injectable()
export class ExperimentsService {
  constructor(
    @InjectModel(Experiment.name) private readonly exps: Model<ExperimentDocument>,
    private readonly db: DatabaseService,
    private readonly activity: ActivityLogService,
    @Optional() private readonly entitlements?: EntitlementsService,
    @Optional() private readonly changes?: RolloutChangesService,
  ) {}

  /** Puts the store-wide changes in or out of effect to match the rollout's state. The flag claim makes it happen once. */
  private async settle(storeId: string, id: unknown): Promise<void> {
    const e: any = await this.exps.findOne({ _id: id as any, storeId }).lean();
    if (!e || e.kind !== 'store' || !this.changes) return;
    this.storeTests.delete(storeId);
    // An experiment changes nothing in the database while it runs (version B is applied per visitor); only "apply" does.
    const wanted = (e.status === 'running' && (e.rolloutType ?? 'experiment') !== 'experiment') || (e.status === 'stopped' && e.winner === 'b');
    if (wanted === !!e.changesApplied) return;
    const claimed = await this.exps.updateOne({ _id: e._id, storeId, changesApplied: !wanted }, { $set: { changesApplied: wanted } });
    if (!claimed.modifiedCount) return;
    if (wanted) {
      const before = await this.changes.apply(storeId, e.changes ?? {});
      await this.exps.updateOne({ _id: e._id, storeId }, { $set: { changesBefore: before } });
    } else await this.changes.revert(storeId, e.changes ?? {}, e.changesBefore ?? {});
  }

  /** A discount, catalog or theme change can be in only one rollout that has not ended (Shopify's rule). */
  private async assertFree(storeId: string, changes: any, selfId?: unknown) {
    const others: any[] = await this.exps.find({ storeId, kind: 'store', status: { $in: ['scheduled', 'running', 'paused'] }, ...(selfId ? { _id: { $ne: selfId as any } } : {}) }).lean();
    const ids = (c: any) => [...(c?.discounts ?? []), ...(c?.catalogs ?? [])].map((x: any) => x.id);
    const mine = new Set(ids(changes));
    for (const o of others) {
      if ((changes?.themeId && o.changes?.themeId) || ids(o.changes).some((x: string) => mine.has(x))) throw new ConflictException(`"${o.name}" already changes this. End that rollout first.`);
    }
  }

  /** Ids of the stores that have a rollout due to start or end (for the cron job). */
  async dueStores(now = new Date()): Promise<string[]> {
    return this.exps.distinct('storeId', { $or: [{ status: 'scheduled', startAt: { $lte: now } }, { status: { $in: ['running', 'paused'] }, endAt: { $ne: null, $lte: now } }] });
  }

  private storeTests = new Map<string, { at: number; rows: any[] }>();
  onModuleInit() { setRolloutResolver({ overrides: (s, b) => this.visitorChanges(s, b), themeFor: (s, id) => this.testTheme(s, id) }); }

  /** Running store-wide A/B tests of a store (cached 15 s: asked on every cart and checkout read). */
  private async runningStoreTests(storeId: string): Promise<any[]> {
    const hit = this.storeTests.get(storeId);
    if (hit && Date.now() - hit.at < 15_000) return hit.rows;
    const rows: any[] = await this.exps.find({ storeId, kind: 'store', rolloutType: 'experiment', status: 'running' }).lean();
    if (this.storeTests.size >= 500) this.storeTests.clear();
    this.storeTests.set(storeId, { at: Date.now(), rows });
    return rows;
  }

  /** What store experiments switch on or off for this browser (version B only). */
  async visitorChanges(storeId: string, bucket: string): Promise<VisitorOverrides> {
    const out: VisitorOverrides = { discountsOn: [], discountsOff: [], catalogsOn: [], catalogsOff: [] };
    for (const e of await this.runningStoreTests(storeId)) {
      if (e.endAt && e.endAt <= new Date()) continue;
      if (assignVariant(String(e._id), bucket, e.trafficPercent, e.splitB) !== 'b') continue;
      for (const d of e.changes?.discounts ?? []) (d.on ? out.discountsOn : out.discountsOff).push(d.id);
      for (const c of e.changes?.catalogs ?? []) (c.on ? out.catalogsOn : out.catalogsOff).push(c.id);
    }
    return out;
  }

  async testTheme(storeId: string, rolloutId: string): Promise<string | null> {
    const e = (await this.runningStoreTests(storeId)).find((x) => String(x._id) === rolloutId);
    return e?.changes?.themeId ?? null;
  }

  /** Launches and events are on every plan; A/B experiments start at Grow. */
  private async assertPlan(storeId: string, rolloutType: string) {
    if (rolloutType === 'experiment') await this.entitlements?.assertFeatureAllowed(storeId, 'rolloutExperimentsAllowed', 'A/B experiments');
  }

  /** Applies the schedule: due rollouts start, passed end dates end them. Called before anything reads rollouts. */
  async sync(storeId: string, now = new Date()): Promise<void> {
    const due: any[] = await this.exps.find({ storeId, $or: [{ status: 'scheduled', startAt: { $lte: now } }, { status: { $in: ['running', 'paused'] }, endAt: { $ne: null, $lte: now } }] }).lean();
    for (const e of due) {
      const type = e.rolloutType ?? 'experiment';
      const over = e.endAt && e.endAt <= now;
      const set = over
        ? { status: 'stopped', stoppedAt: e.endAt, startedAt: e.startedAt ?? e.startAt, winner: winnerAtEnd(type), ...(winnerAtEnd(type) ? { appliedAt: e.endAt } : {}) }
        : { status: 'running', startedAt: e.startAt };
      await this.exps.updateOne({ _id: e._id, storeId, status: e.status }, { $set: set });
      await this.settle(storeId, e._id);
    }
  }

  private audit(storeId: string, actor: Actor, action: string, description: string, targetId?: string) {
    return this.activity.log({ storeId, category: 'experiments', action, description, actorId: actor.id, actorRole: actor.role, targetId: targetId ?? '', targetType: 'experiment' } as any).catch(() => undefined);
  }

  // ── seller ────────────────────────────────────────────────────────────────
  async list(storeId: string) { await this.sync(storeId); return this.exps.find({ storeId }).sort({ createdAt: -1 }).lean(); }

  async create(storeId: string, actor: Actor, body: any) {
    const v = validateExperiment(body); if (!v.ok) throw new BadRequestException(v.error);
    if ((await this.exps.countDocuments({ storeId })) >= MAX_EXPERIMENTS_PER_STORE) throw new BadRequestException(`At most ${MAX_EXPERIMENTS_PER_STORE} experiments per store. Delete an old one first.`);
    await this.assertPlan(storeId, v.data.rolloutType);
    if (v.data.rolloutType !== 'experiment') v.data.splitB = 100;
    if (v.data.kind === 'store') await this.changes?.assertOwn(storeId, v.data.changes);
    const e = await this.exps.create({ ...v.data, storeId, status: 'draft' });
    await this.audit(storeId, actor, 'experiment_created', `Experiment "${e.name}" created`, String(e._id));
    return e.toObject();
  }

  /** Only a draft or a scheduled rollout can change: editing a running test would mix two different tests in one result. */
  async update(storeId: string, actor: Actor, id: string, body: any) {
    if (!isOid(id)) throw new NotFoundException('Experiment not found');
    const cur: any = await this.exps.findOne({ _id: id, storeId }).lean();
    if (!cur) throw new NotFoundException('Experiment not found');
    if (!['draft', 'scheduled'].includes(cur.status)) throw new ConflictException('Only a draft or scheduled rollout can be edited. End it and make a new one.');
    const v = validateExperiment(body, cur.kind); if (!v.ok) throw new BadRequestException(v.error);
    const type = cur.rolloutType ?? 'experiment';
    if (type !== 'experiment') v.data.splitB = 100;
    if (cur.kind === 'store' && v.data.changes) { await this.changes?.assertOwn(storeId, v.data.changes); await this.assertFree(storeId, v.data.changes, cur._id); }
    if (cur.status === 'scheduled') {
      const start: Date | null = v.data.startAt !== undefined ? v.data.startAt : cur.startAt;
      if (!start) throw new BadRequestException('A scheduled rollout needs a start date');
      const problem = scheduleProblem(type, start, v.data.endAt !== undefined ? v.data.endAt : cur.endAt, v.data.trafficPercent ?? cur.trafficPercent);
      if (problem) throw new BadRequestException(problem);
    }
    const e: any = await this.exps.findOneAndUpdate({ _id: id, storeId, status: cur.status }, { $set: v.data }, { new: true }).lean();
    if (!e) throw new ConflictException('The rollout changed in the meantime.');
    await this.audit(storeId, actor, 'experiment_updated', `Experiment "${e.name}" updated`, id);
    return e;
  }

  async remove(storeId: string, actor: Actor, id: string) {
    if (!isOid(id)) throw new NotFoundException('Experiment not found');
    // A paused or ended rollout has no changes waiting to be rolled back (`settle`), so deleting it is safe.
    const e: any = await this.exps.findOneAndDelete({ _id: id, storeId, status: { $ne: 'running' } }).lean();
    if (!e) throw new ConflictException('Experiment not found, or it is running (stop it first).');
    await this.audit(storeId, actor, 'experiment_deleted', `Experiment "${e.name}" deleted`, id);
    return { success: true };
  }

  /**
   * start (draft -> running, or scheduled when the start date is ahead; a scheduled one starts now), resume, pause, and stop
   * (ends it: `apply` true keeps the change for everyone, false rolls it back). Each is a conditional update.
   */
  async transition(storeId: string, actor: Actor, id: string, action: 'start' | 'pause' | 'resume' | 'stop', apply?: boolean) {
    if (!isOid(id)) throw new NotFoundException('Experiment not found');
    await this.sync(storeId);
    const cur: any = await this.exps.findOne({ _id: id, storeId }).lean();
    if (!cur) throw new NotFoundException('Experiment not found');
    const now = new Date();
    const type = cur.rolloutType ?? 'experiment';
    if (action === 'start' || action === 'resume') {
      const from = action === 'start' ? ['draft', 'scheduled'] : ['paused'];
      if (!from.includes(cur.status)) throw new ConflictException(`This experiment cannot be ${action === 'start' ? 'started' : 'resumed'} now.`);
      if (cur.kind === 'store') { await this.changes?.assertOwn(storeId, cur.changes ?? {}); await this.assertFree(storeId, cur.changes, cur._id); }
      if ((await this.exps.countDocuments({ storeId, status: 'running' })) >= MAX_RUNNING) throw new ConflictException(`At most ${MAX_RUNNING} experiments can run at once.`);
      const clash = cur.kind !== 'store' && await this.exps.exists({ storeId, status: { $in: ['running', 'scheduled'] }, _id: { $ne: cur._id }, ...(cur.kind === 'section' ? { sectionId: cur.sectionId } : { kind: 'theme_settings' }) });
      if (clash) throw new ConflictException(cur.kind === 'section' ? 'Another experiment is already running on this section.' : 'Another theme experiment is already running.');
      await this.assertPlan(storeId, type);
      let set: Record<string, unknown> = { status: 'running' };
      if (action === 'start') {
        // Starting a scheduled rollout by hand means "now".
        const later = cur.status === 'draft' && cur.startAt && cur.startAt > now;
        const start: Date = later ? cur.startAt : now;
        const end: Date | null = cur.endAt ?? defaultEnd(type, start);
        const problem = scheduleProblem(type, start, end, cur.trafficPercent, now);
        if (problem) throw new BadRequestException(problem);
        set = later ? { status: 'scheduled', endAt: end } : { status: 'running', startedAt: now, startAt: start, endAt: end };
      }
      const e: any = await this.exps.findOneAndUpdate({ _id: cur._id, storeId, status: { $in: from as any } }, { $set: set }, { new: true }).lean();
      if (!e) throw new ConflictException('The experiment changed in the meantime.');
      await this.settle(storeId, cur._id);
      await this.audit(storeId, actor, `experiment_${action}`, `Experiment "${e.name}" ${action === 'start' ? 'started' : 'resumed'}`, id);
      return e;
    }
    // Store-wide changes are either kept or rolled back: not choosing means rolled back.
    const keep = cur.kind === 'store' && type !== 'experiment' ? apply === true : apply;
    const ended = typeof keep === 'boolean' ? { winner: keep ? 'b' : 'a', appliedAt: now } : {};
    const map = { pause: { from: ['running'], set: { status: 'paused' } }, stop: { from: ['running', 'paused'], set: { status: 'stopped', stoppedAt: now, ...ended } } } as const;
    const m = map[action];
    const e: any = await this.exps.findOneAndUpdate({ _id: cur._id, storeId, status: { $in: [...m.from] } }, { $set: m.set }, { new: true }).lean();
    if (!e) throw new ConflictException(`This experiment cannot be ${action === 'pause' ? 'paused' : 'stopped'} now.`);
    await this.settle(storeId, cur._id);
    await this.audit(storeId, actor, `experiment_${action}`, `Experiment "${e.name}" ${action === 'pause' ? 'paused' : 'stopped'}`, id);
    return e;
  }

  /** Pick the winner of a stopped test. 'b' = variant B is shown to every visitor (its changes stay out of the section itself, so it is reversible); 'a' = back to the original. */
  async applyWinner(storeId: string, actor: Actor, id: string, winner: string) {
    if (!isOid(id)) throw new NotFoundException('Experiment not found');
    await this.sync(storeId);
    if (winner !== 'a' && winner !== 'b') throw new BadRequestException('Winner must be a or b');
    const e: any = await this.exps.findOneAndUpdate({ _id: id, storeId, status: 'stopped', winner: null }, { $set: { winner, appliedAt: new Date() } }, { new: true }).lean();
    if (!e) throw new ConflictException('Stop the experiment first (and a winner can be picked only once).');
    await this.settle(storeId, id);
    await this.audit(storeId, actor, 'experiment_winner', `Experiment "${e.name}": variant ${winner.toUpperCase()} chosen`, id);
    return e;
  }

  /** Visits, funnel steps and orders per variant (the unit is a visit/session) + a plain-language verdict on orders. */
  async results(storeId: string, id: string) {
    if (!isOid(id)) throw new NotFoundException('Experiment not found');
    const e: any = await this.exps.findOne({ _id: id, storeId }).lean();
    if (!e) throw new NotFoundException('Experiment not found');
    const rows: any[] = await (this.db.repositories as any).storefrontSessionModel.aggregate([
      { $match: { storeId, 'experiments.experimentId': id } },
      { $unwind: '$experiments' }, { $match: { 'experiments.experimentId': id } },
      { $group: { _id: '$experiments.variant', visits: { $sum: 1 }, addedToCart: { $sum: { $cond: ['$addedToCart', 1, 0] } }, reachedCheckout: { $sum: { $cond: ['$reachedCheckout', 1, 0] } }, orders: { $sum: { $cond: ['$converted', 1, 0] } }, bounced: { $sum: { $cond: [{ $lte: ['$pageViews', 1] }, 1, 0] } } } },
    ]);
    const zero: VariantCounts = { visits: 0, addedToCart: 0, reachedCheckout: 0, orders: 0, bounced: 0 };
    const by = (k: 'a' | 'b'): VariantCounts => { const r = rows.find((x) => x._id === k); return r ? { visits: r.visits, addedToCart: r.addedToCart, reachedCheckout: r.reachedCheckout, orders: r.orders, bounced: r.bounced ?? 0 } : { ...zero }; };
    const a = by('a'); const b = by('b');
    const rate = (c: VariantCounts) => (c.visits ? Math.round((c.orders / c.visits) * 10000) / 100 : 0);
    return { experimentId: id, status: e.status, winner: e.winner, startedAt: e.startedAt, rolloutType: e.rolloutType ?? 'experiment', variants: { a: { ...a, conversionRate: rate(a), metrics: metricsOf(a) }, b: { ...b, conversionRate: rate(b), metrics: metricsOf(b) } }, ...verdict(a, b) };
  }

  /** A link that shows the change to whoever opens it (2 days). It is never counted in the results. */
  async previewLink(storeId: string, id: string): Promise<{ url: string; expiresAt: Date }> {
    if (!isOid(id)) throw new NotFoundException('Experiment not found');
    const e: any = await this.exps.findOne({ _id: id, storeId }).lean();
    if (!e) throw new NotFoundException('Experiment not found');
    if (e.kind === 'store' && !(e.rolloutType === 'experiment' && e.changes?.themeId)) throw new BadRequestException('Only a section, theme setting or theme test has a preview link.');
    const store: any = await (this.db.repositories as any).storeModel.findOne({ _id: storeId }).select('slug primaryDomain').lean();
    return { url: `${storefrontOrigin(store ?? {})}/?rollout_preview=${signRolloutPreviewToken(id)}`, expiresAt: new Date(Date.now() + ROLLOUT_PREVIEW_MS) };
  }

  // ── storefront (public, anonymous) ────────────────────────────────────────
  /** What this visitor should see. No valid analytics visitor id (no consent) = nothing: everybody without consent sees the normal store. */
  async assignments(storeId: string, visitorId: string, preview?: string): Promise<Assignment[]> {
    if (!isOid(storeId)) return [];
    const previewId = preview ? verifyRolloutPreviewToken(preview) : null;
    if (isOid(previewId)) {
      const p: any = await this.exps.findOne({ _id: previewId, storeId }).lean();
      // Only the previewed change: other tests would blur what is being looked at.
      if (p) return [{ experimentId: String(p._id), kind: p.kind, sectionId: p.sectionId ?? null, variant: 'winner', overrides: p.overrides ?? {}, ...(p.kind === 'store' ? { themeId: p.changes?.themeId ?? null } : {}) }];
    }
    await this.sync(storeId);
    const all: any[] = await this.exps.find({ storeId, $or: [{ status: 'running' }, { status: 'stopped', winner: 'b' }] }).lean();
    // Store-wide launches and events (and applied winners) are already in the database; only a running store TEST is per visitor.
    const exps = all.filter((e) => e.kind !== 'store' || (e.rolloutType === 'experiment' && e.status === 'running'));
    const out: Assignment[] = [];
    for (const e of exps) {
      const base = { experimentId: String(e._id), kind: e.kind, sectionId: e.sectionId ?? null };
      if (e.status === 'stopped') { out.push({ ...base, variant: 'winner', overrides: e.overrides ?? {} }); continue; }
      // A launch or event for everyone also reaches visitors who did not allow analytics (they are just not counted).
      if (!isAnalyticsId(visitorId)) { if ((e.rolloutType ?? 'experiment') !== 'experiment' && e.trafficPercent >= 100) out.push({ ...base, variant: 'winner', overrides: e.overrides ?? {} }); continue; }
      const v = assignVariant(String(e._id), visitorId, e.trafficPercent, e.splitB);
      if (v) out.push({ ...base, variant: v, overrides: v === 'b' ? e.overrides ?? {} : {}, ...(e.kind === 'store' ? { themeId: v === 'b' ? e.changes?.themeId ?? null : null } : {}) });
    }
    return out;
  }

  /** The visit joined a test. The server recomputes the variant (the browser cannot pick one) and writes it once onto that visit. */
  async recordExposure(storeId: string, input: { sessionId: string; visitorId: string; bucketId?: string; experimentId: string }): Promise<{ recorded: boolean }> {
    // The version a browser sees comes from its essential cookie; the visit it is counted on belongs to the analytics visitor id.
    const bucket = isAnalyticsId(input.bucketId) ? input.bucketId : input.visitorId;
    if (!isOid(storeId) || !isOid(input.experimentId) || !isAnalyticsId(input.sessionId) || !isAnalyticsId(input.visitorId)) return { recorded: false };
    await this.sync(storeId);
    const e: any = await this.exps.findOne({ _id: input.experimentId, storeId, status: 'running' }).lean();
    if (!e) return { recorded: false };
    const variant = assignVariant(String(e._id), bucket, e.trafficPercent, e.splitB);
    if (!variant) return { recorded: false };
    const r = await (this.db.repositories as any).storefrontSessionModel.updateOne(
      { storeId, sessionId: input.sessionId, visitorId: input.visitorId, 'experiments.experimentId': { $ne: String(e._id) } },
      { $push: { experiments: { experimentId: String(e._id), variant } } },
    );
    return { recorded: r.modifiedCount > 0 };
  }
}
