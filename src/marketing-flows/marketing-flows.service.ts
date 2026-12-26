/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isEmail } from 'class-validator';
import { isValidObjectId, Model } from 'mongoose';
import { DatabaseService } from '@/database/databaseservice';
import { EmailService } from '@/otp/services/email.service';
import { EntitlementsService } from '@/platform-plans/entitlements.service';
import { CustomerSegmentsService } from '@/customer-segments/customer-segments.service';
import { newsletterUnsubscribeUrl, normalizeEmail } from '@/newsletter/newsletter-consent.util';
import {
  discountCodeHtml, renderMarketingEmail, renderMergeTags, storePublicUrl, textToHtml, unsubscribeHeaders, withAddress,
} from '@/newsletter/marketing-email.util';
import { MarketingFlow, MarketingFlowRun, FlowStatus } from './marketing-flow.schema';
import { FlowStep, MAX_FLOWS_PER_STORE, normalizeFlowInput, waitMs } from './marketing-flow.util';

const BATCH = 500;
const RUNS_PER_TICK = 300;
const LEASE_MS = 15 * 60_000;
/** A cart counts as abandoned after this long without any change. */
const ABANDON_IDLE_MS = 60 * 60_000;

type StoreLite = { _id: any; name: string; slug?: string; customDomain?: string | null; customDomainStatus?: string; contactEmail?: string | null; mailingAddress?: string | null };
type Outcome = 'sent' | 'skipped' | 'unsubscribed' | 'no_room' | 'failed';

/**
 * Seller-built email flows (Shopify "Flow"/Klaviyo style, kept to what is safe for marketing mail):
 *   trigger (subscribed / first order / every order) -> wait / email / condition steps, in order, per person.
 * Rules that never bend: marketing mail only reaches ACTIVE subscribers and carries an unsubscribe link (a person who
 * unsubscribes mid-flow leaves at the next email), every email counts against the plan's monthly marketing allowance
 * (logged in the same send log as the other automations), each (run, step) is sent at most once, and a flow only
 * enrols events that happen after the seller switched it on.
 */
@Injectable()
export class MarketingFlowsService {
  private readonly logger = new Logger(MarketingFlowsService.name);

  constructor(
    @InjectModel(MarketingFlow.name) private readonly flowModel: Model<MarketingFlow>,
    @InjectModel(MarketingFlowRun.name) private readonly runModel: Model<MarketingFlowRun>,
    private readonly db: DatabaseService,
    private readonly emailService: EmailService,
    private readonly entitlements: EntitlementsService,
    private readonly segments: CustomerSegmentsService,
  ) {}

  private get r() { return this.db.repositories; }

  async assertStoreOwner(storeId: string, sellerId: string) {
    const store = await this.r.storeModel.findOne({ _id: storeId, isDelete: false }).select('sellerId').lean().catch(() => null);
    if (!store) throw new NotFoundException('Store not found');
    if (String((store as any).sellerId) !== String(sellerId)) throw new ForbiddenException('Not your store');
  }

  private async assertPlan(storeId: string) {
    await this.entitlements.assertFeatureAllowed(storeId, 'emailCampaignsAllowed', 'Email flows');
  }

  private async loadStore(storeId: string): Promise<StoreLite | null> {
    return (await this.r.storeModel.findOne({ _id: storeId, isDelete: false })
      .select('name slug customDomain customDomainStatus contactEmail mailingAddress').lean().catch(() => null)) as any;
  }

  // ── Seller API ───────────────────────────────────────────────────────────

  private view(f: any, counts?: Record<string, number>) {
    return {
      id: String(f._id), name: f.name, status: f.status, trigger: f.trigger, steps: f.steps ?? [], exitOnOrder: f.exitOnOrder === true,
      activatedAt: f.activatedAt ?? null, sent: f.sentCount ?? 0,
      people: { active: counts?.active ?? 0, completed: counts?.completed ?? 0, exited: counts?.exited ?? 0 },
      createdAt: f.createdAt, updatedAt: f.updatedAt,
    };
  }

  async list(storeId: string) {
    const flows: any[] = await this.flowModel.find({ storeId }).sort({ createdAt: -1 }).limit(MAX_FLOWS_PER_STORE).lean();
    const rows: any[] = flows.length
      ? await this.runModel.aggregate([{ $match: { flowId: { $in: flows.map((f) => String(f._id)) } } }, { $group: { _id: { f: '$flowId', s: '$status' }, n: { $sum: 1 } } }])
      : [];
    const byFlow = new Map<string, Record<string, number>>();
    for (const x of rows) byFlow.set(x._id.f, { ...(byFlow.get(x._id.f) ?? {}), [x._id.s]: x.n });
    return { success: true, data: flows.map((f) => this.view(f, byFlow.get(String(f._id)))) };
  }

  private async owned(storeId: string, id: string): Promise<any> {
    if (!isValidObjectId(id)) throw new NotFoundException('Flow not found');
    const f = await this.flowModel.findOne({ _id: id, storeId }).lean();
    if (!f) throw new NotFoundException('Flow not found');
    return f;
  }

  async get(storeId: string, id: string) {
    const f = await this.owned(storeId, id);
    const rows: any[] = await this.runModel.aggregate([{ $match: { flowId: String(f._id) } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
    return { success: true, data: this.view(f, Object.fromEntries(rows.map((x) => [x._id, x.n]))) };
  }

  /** Codes must be real coupons of this store, and condition segments must exist: a typo must not go out to every recipient. */
  private async checkReferences(storeId: string, steps: FlowStep[]) {
    for (const s of steps) {
      if (s.type === 'email' && s.discountCode) {
        const c = await this.r.couponModel.findOne({ storeId, code: s.discountCode, isDelete: false }).select('_id').lean();
        if (!c) throw new BadRequestException(`Discount code "${s.discountCode}" doesn't exist in this store. Create it under Marketing → Coupons first.`);
      }
      if (s.type === 'condition' && !(await this.segments.resolveMembers(storeId, s.segmentId!))) {
        throw new BadRequestException('One of the segments in this flow no longer exists. Pick another one.');
      }
    }
  }

  async create(storeId: string, body: unknown) {
    await this.assertPlan(storeId);
    if ((await this.flowModel.countDocuments({ storeId })) >= MAX_FLOWS_PER_STORE) throw new BadRequestException(`You can have up to ${MAX_FLOWS_PER_STORE} flows`);
    const input = normalizeFlowInput(body);
    await this.checkReferences(storeId, input.steps);
    const f = await this.flowModel.create({ storeId, ...input, status: 'draft' });
    return { success: true, message: 'Flow saved', data: this.view(f.toObject()) };
  }

  async update(storeId: string, id: string, body: unknown) {
    const f = await this.owned(storeId, id);
    if (f.status === 'active') throw new BadRequestException('Pause the flow before editing it, so people already inside do not get a mixed-up sequence');
    const input = normalizeFlowInput(body);
    await this.checkReferences(storeId, input.steps);
    const updated = await this.flowModel.findOneAndUpdate({ _id: id, storeId, status: { $ne: 'active' } }, { $set: input }, { new: true }).lean();
    if (!updated) throw new BadRequestException('The flow was switched on while you were editing. Pause it and try again.');
    return { success: true, message: 'Flow saved', data: this.view(updated) };
  }

  async setStatus(storeId: string, id: string, status: unknown) {
    if (status !== 'active' && status !== 'paused') throw new BadRequestException('Status must be active or paused');
    const f = await this.owned(storeId, id);
    if (status === 'active') {
      await this.assertPlan(storeId);
      const input = normalizeFlowInput({ name: f.name, trigger: f.trigger, steps: f.steps, exitOnOrder: f.exitOnOrder === true }); // still valid as stored
      await this.checkReferences(storeId, input.steps);
      const now = new Date();
      // First time on: only events from now on enter. Switching back on after a pause keeps the original scan position.
      const set: Record<string, unknown> = { status: 'active' as FlowStatus };
      if (!f.activatedAt) { set.activatedAt = now; set.enrollCursor = now; }
      await this.flowModel.updateOne({ _id: id, storeId }, { $set: set });
    } else {
      await this.flowModel.updateOne({ _id: id, storeId }, { $set: { status: 'paused' } });
    }
    return this.get(storeId, id);
  }

  async remove(storeId: string, id: string) {
    const f = await this.owned(storeId, id);
    if (f.status === 'active') throw new BadRequestException('Pause the flow before deleting it');
    await this.flowModel.deleteOne({ _id: id, storeId });
    await this.runModel.deleteMany({ flowId: String(f._id) });
    return { success: true, message: 'Flow deleted' };
  }

  /** "[Test]" copy of one email step, with sample data, sent to the person who asked. */
  async sendTest(storeId: string, id: string, stepId: string, email: string | null) {
    if (!email || !isEmail(email)) throw new BadRequestException('No email address to send the test to');
    const f = await this.owned(storeId, id);
    const step = (f.steps as FlowStep[]).find((s) => s.id === stepId && s.type === 'email');
    if (!step) throw new NotFoundException('Email step not found');
    const store = await this.loadStore(storeId);
    if (!store) throw new NotFoundException('Store not found');
    const built = this.buildEmail(store, step, { customerName: 'Alex', orderNumber: '#1001' }, '#', 'This is a test of one of your flow emails.');
    const ok = await this.emailService.sendMail(email, `[Test] ${built.subject}`, built.html, store.contactEmail ?? null, undefined, undefined, store.name);
    if (!ok) throw new BadRequestException('The test email could not be sent. Check the email settings and try again.');
    return { success: true, message: `Test email sent to ${email}` };
  }

  private buildEmail(store: StoreLite, step: FlowStep, who: { customerName: string; orderNumber: string; toCart?: boolean }, unsubscribeUrl: string | null, reasonText?: string) {
    const shopUrl = storePublicUrl(store) ?? '';
    const vars = { customerName: who.customerName || 'there', storeName: store.name, shopUrl, orderNumber: who.orderNumber, discountCode: step.discountCode ?? '' };
    const subject = renderMergeTags(step.subject ?? '', vars);
    const reason = withAddress(reasonText ?? `You're receiving this because you subscribed to emails from ${store.name}.`, store.mailingAddress);
    const html = renderMarketingEmail({
      senderName: store.name,
      heading: subject,
      bodyHtml: textToHtml(renderMergeTags(step.message ?? '', vars)),
      extraHtml: step.discountCode ? discountCodeHtml(step.discountCode) : '',
      cta: shopUrl ? { url: who.toCart ? `${shopUrl.replace(/\/+$/, '')}/cart` : shopUrl, label: step.ctaLabel || (who.toCart ? 'Back to my cart' : 'Shop now') } : null,
      reason,
      unsubscribeUrl,
    });
    return { subject, html };
  }

  // ── Engine ───────────────────────────────────────────────────────────────

  /** Marketing emails each store may still send this month, looked up once per tick and counted down locally. */
  private room = new Map<string, number>();
  private async takeRoom(storeId: string): Promise<boolean> {
    if (!this.room.has(storeId)) {
      let n = 0;
      try { n = await this.entitlements.getEmailRoom(storeId); } catch { n = 0; }
      this.room.set(storeId, n);
    }
    const n = this.room.get(storeId) ?? 0;
    if (n < 1) return false;
    this.room.set(storeId, n - 1);
    return true;
  }
  private giveRoomBack(storeId: string) { this.room.set(storeId, (this.room.get(storeId) ?? 0) + 1); }

  /** One scheduler tick: let new people in, then move everyone whose next step is due. Never throws. */
  async tick(): Promise<{ enrolled: number; sent: number }> {
    this.room = new Map();
    let enrolled = 0;
    const active: any[] = await this.flowModel.find({ status: 'active' }).lean();
    for (const f of active) {
      try {
        if (!(await this.planOk(f.storeId))) continue;
        enrolled += await this.enroll(f);
      } catch (e: any) { this.logger.error(`flow ${f._id} enrolment failed: ${e?.message}`); }
    }
    const sent = await this.advance();
    return { enrolled, sent };
  }

  private async planOk(storeId: string): Promise<boolean> {
    try { await this.entitlements.assertFeatureAllowed(storeId, 'emailCampaignsAllowed', 'Email flows'); return true; } catch { return false; }
  }

  private async enroll(flow: any): Promise<number> {
    const storeId = String(flow.storeId);
    const activatedAt: Date = flow.activatedAt ?? new Date();
    const cursor: Date = flow.enrollCursor ?? activatedAt;
    const candidates: { email: string; userId: string | null; orderNumber: string; refKey: string }[] = [];
    let newCursor: Date = cursor;

    if (flow.trigger === 'subscribed') {
      const rows: any[] = await this.r.newsletterSubscriberModel
        .find({ storeId, isActive: true, updatedAt: { $gte: cursor } }).sort({ updatedAt: 1 }).limit(BATCH).lean();
      for (const s of rows) {
        const joined = new Date(s.consentAt ?? s.createdAt ?? 0);
        if (joined >= activatedAt) candidates.push({ email: normalizeEmail(s.email), userId: s.userId ?? null, orderNumber: '', refKey: `sub:${normalizeEmail(s.email)}` });
      }
      if (rows.length) newCursor = new Date(rows[rows.length - 1].updatedAt);
    } else if (flow.trigger === 'abandoned_cart') {
      const idleBefore = new Date(Date.now() - ABANDON_IDLE_MS);
      const carts: any[] = await this.r.checkoutModel
        .find({
          isDelete: false, status: { $in: ['pending', 'payment_pending'] }, recoveredAt: null, 'items.storeId': storeId,
          createdAt: { $gte: activatedAt }, updatedAt: { $gte: cursor, $lte: idleBefore },
        })
        .select('userId updatedAt').sort({ updatedAt: 1 }).limit(BATCH).lean();
      const ids = [...new Set(carts.map((c) => String(c.userId)))].filter((x) => isValidObjectId(x));
      const users: any[] = ids.length ? await this.r.userModel.find({ _id: { $in: ids } }).select('email contactEmail isGuest').lean() : [];
      const byId = new Map(users.map((u) => [String(u._id), u]));
      for (const c of carts) {
        const u = byId.get(String(c.userId));
        const email = normalizeEmail(u?.contactEmail || (u?.isGuest ? '' : u?.email) || '');
        if (!email || !email.includes('@')) continue;
        candidates.push({ email, userId: String(c.userId), orderNumber: '', refKey: `checkout:${c._id}` });
      }
      if (carts.length) newCursor = new Date(carts[carts.length - 1].updatedAt);
    } else {
      const orders: any[] = await this.r.orderModel
        .find({ isDelete: false, createdAt: { $gte: cursor }, sellerOrders: { $elemMatch: { storeId, status: { $ne: 'cancelled' } } } })
        .select('userId orderNumber createdAt').sort({ createdAt: 1 }).limit(BATCH).lean();
      const ids = [...new Set(orders.map((o) => String(o.userId)))].filter((x) => isValidObjectId(x));
      const users: any[] = ids.length ? await this.r.userModel.find({ _id: { $in: ids } }).select('email contactEmail isGuest').lean() : [];
      const byId = new Map(users.map((u) => [String(u._id), u]));
      for (const o of orders) {
        if (new Date(o.createdAt) < activatedAt) continue;
        const u = byId.get(String(o.userId));
        const email = normalizeEmail(u?.contactEmail || (u?.isGuest ? '' : u?.email) || '');
        if (!email || !email.includes('@')) continue;
        if (flow.trigger === 'first_order') {
          const earlier = await this.r.orderModel.countDocuments({ userId: String(o.userId), isDelete: false, createdAt: { $lt: o.createdAt }, 'sellerOrders.storeId': storeId });
          if (earlier > 0) continue;
          candidates.push({ email, userId: String(o.userId), orderNumber: o.orderNumber ? `#${o.orderNumber}` : '', refKey: `person:${email}` });
        } else {
          candidates.push({ email, userId: String(o.userId), orderNumber: o.orderNumber ? `#${o.orderNumber}` : '', refKey: `order:${o._id}` });
        }
      }
      if (orders.length) newCursor = new Date(orders[orders.length - 1].createdAt);
    }

    let n = 0;
    const now = new Date();
    for (const c of candidates) {
      try {
        await this.runModel.create({ flowId: String(flow._id), storeId, email: c.email, userId: c.userId, orderNumber: c.orderNumber, refKey: c.refKey, stepIndex: 0, nextRunAt: now, status: 'active' });
        n++;
      } catch (e: any) { if (e?.code !== 11000) throw e; } // already inside this flow
    }
    if (newCursor.getTime() !== cursor.getTime()) await this.flowModel.updateOne({ _id: flow._id }, { $set: { enrollCursor: newCursor } });
    return n;
  }

  private async advance(): Promise<number> {
    const now = new Date();
    const due: any[] = await this.runModel.find({ status: 'active', nextRunAt: { $lte: now } }).sort({ nextRunAt: 1 }).limit(RUNS_PER_TICK).lean();
    const flows = new Map<string, any | null>();
    const members = new Map<string, { ids: Set<string>; emails: Set<string> } | null>();
    let sent = 0;
    for (const d of due) {
      try {
        let flow = flows.get(d.flowId);
        if (flow === undefined) { flow = await this.flowModel.findById(d.flowId).lean().catch(() => null); flows.set(d.flowId, flow); }
        if (!flow || flow.status !== 'active') continue; // paused: stays put, nothing is lost
        const claimed: any = await this.runModel.findOneAndUpdate(
          { _id: d._id, status: 'active', nextRunAt: { $lte: now } },
          { $set: { nextRunAt: new Date(Date.now() + LEASE_MS) } },
          { new: true },
        ).lean();
        if (!claimed) continue;
        sent += await this.runSteps(flow, claimed, members);
      } catch (e: any) { this.logger.error(`flow run ${d._id} failed: ${e?.message}`); }
    }
    return sent;
  }

  private async runSteps(flow: any, run: any, members: Map<string, { ids: Set<string>; emails: Set<string> } | null>): Promise<number> {
    const steps = (flow.steps ?? []) as FlowStep[];
    const storeId = String(flow.storeId);
    let i = run.stepIndex as number;
    let sent = 0;
    const exit = async (reason: string, at: number) => {
      await this.runModel.updateOne({ _id: run._id }, { $set: { status: 'exited', exitReason: reason, stepIndex: at } });
    };

    if (flow.exitOnOrder === true && (await this.hasBought(storeId, run))) { await exit('ordered', i); return sent; }

    for (let guard = 0; i < steps.length && guard < steps.length + 1; guard++) {
      const step = steps[i];
      if (step.type === 'wait') {
        await this.runModel.updateOne({ _id: run._id }, { $set: { stepIndex: i + 1, nextRunAt: new Date(Date.now() + waitMs(step)) } });
        return sent;
      }
      if (step.type === 'condition') {
        const key = `${storeId}:${step.segmentId}`;
        if (!members.has(key)) members.set(key, await this.segments.resolveMembers(storeId, step.segmentId!).catch(() => null));
        const m = members.get(key);
        if (!m) { await exit('segment_missing', i); return sent; }
        const inside = m.emails.has(run.email) || (!!run.userId && m.ids.has(String(run.userId)));
        if ((step.mode === 'not_in') === inside) { await exit('condition', i); return sent; }
        i++;
        continue;
      }
      const outcome = await this.sendEmailStep(storeId, flow, run, step);
      if (outcome === 'unsubscribed') { await exit('unsubscribed', i); return sent; }
      if (outcome === 'no_room') {
        await this.runModel.updateOne({ _id: run._id }, { $set: { stepIndex: i, nextRunAt: new Date(Date.now() + 60 * 60_000) } });
        return sent;
      }
      if (outcome === 'failed') {
        await this.runModel.updateOne({ _id: run._id }, { $set: { stepIndex: i, nextRunAt: new Date(Date.now() + 30 * 60_000) } });
        return sent;
      }
      if (outcome === 'sent') sent++;
      i++;
    }
    await this.runModel.updateOne({ _id: run._id }, { $set: { status: 'completed', stepIndex: i } });
    return sent;
  }

  /** True once the person ordered from this store after entering the flow (or, for a cart flow, that very cart was paid / recovered). */
  private async hasBought(storeId: string, run: any): Promise<boolean> {
    try {
      if (String(run.refKey).startsWith('checkout:')) {
        const cid = String(run.refKey).slice('checkout:'.length);
        if (isValidObjectId(cid) && (await this.r.checkoutModel.exists({ _id: cid, $or: [{ status: 'completed' }, { recoveredAt: { $ne: null } }] }))) return true;
      }
      if (!run.userId) return false;
      return !!(await this.r.orderModel.exists({
        isDelete: false, userId: String(run.userId), createdAt: { $gte: run.createdAt },
        sellerOrders: { $elemMatch: { storeId, status: { $ne: 'cancelled' } } },
      }));
    } catch { return false; } // a failed lookup must not drop anyone from the flow
  }

  private async sendEmailStep(storeId: string, flow: any, run: any, step: FlowStep): Promise<Outcome> {
    const sub: any = await this.r.newsletterSubscriberModel.findOne({ storeId, email: run.email, isActive: true }).select('unsubscribeToken').lean();
    if (!sub) return 'unsubscribed'; // marketing mail only ever reaches people who are subscribed right now
    const store = await this.loadStore(storeId);
    if (!store) return 'failed';
    if (!(await this.takeRoom(storeId))) return 'no_room';

    const refKey = `flow:${run._id}:${step.id}`;
    let logId: string;
    try {
      logId = String((await this.r.automationSendLogModel.create({ storeId, type: 'flow', email: run.email, refKey, delivered: false }))._id);
    } catch (e: any) {
      this.giveRoomBack(storeId);
      if (e?.code === 11000) return 'skipped'; // this step was already sent for this person (a crash between send and save)
      throw e;
    }

    let name = '';
    if (run.userId && isValidObjectId(run.userId)) name = String(((await this.r.userModel.findById(run.userId).select('name').lean()) as any)?.name ?? '');
    const unsubscribeUrl = newsletterUnsubscribeUrl(sub.unsubscribeToken);
    const built = this.buildEmail(store, step, { customerName: name, orderNumber: run.orderNumber ?? '', toCart: String(run.refKey).startsWith('checkout:') }, unsubscribeUrl);
    const ok = await this.emailService.sendMail(run.email, built.subject, built.html, store.contactEmail ?? null, unsubscribeHeaders(unsubscribeUrl), undefined, store.name);
    if (!ok) {
      await this.r.automationSendLogModel.deleteOne({ _id: logId }); // drop the claim so the retry can send
      this.giveRoomBack(storeId);
      return 'failed';
    }
    await this.r.automationSendLogModel.updateOne({ _id: logId }, { $set: { delivered: true } });
    await this.flowModel.updateOne({ _id: flow._id }, { $inc: { sentCount: 1 } });
    return 'sent';
  }
}
