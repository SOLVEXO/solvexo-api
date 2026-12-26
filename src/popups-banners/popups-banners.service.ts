import { BadRequestException, Injectable, NotFoundException, Optional, Inject, forwardRef } from '@nestjs/common';
import { isEmail } from 'class-validator';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { randomBytes } from 'crypto';
import { DatabaseService } from '../database/databaseservice';
import { resolveStoreTimeZone } from '../common/store-timezone.util';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { StorefrontCachePurgeService } from '../storefront/storefront-cache-purge.service';
import { CustomerSegmentsService } from '../customer-segments/customer-segments.service';
import { NewsletterService } from '../newsletter/newsletter.service';
import { CAMPAIGN_STATUSES, MAX_CAMPAIGNS_PER_STORE, cleanCampaignInput } from './campaign-validate.util';
import { StoreCampaign, StoreCampaignDocument } from './store-campaign.schema';

/** The code shown after sign-up is handed out only to someone who signed up: the public copy of the design carries a flag instead. */
function hideSuccessCodes(design: any) {
  if (!Array.isArray(design?.blocks)) return design;
  return { ...design, blocks: design.blocks.map((b: any) => (b?.type === 'email_form' && b.props?.successCode ? { ...b, props: { ...b.props, successCode: undefined, hasSuccessCode: true } } : b)) };
}

const EVENT_FIELD: Record<string, string> = { view: 'views', click: 'clicks', close: 'closes', convert: 'conversions' };

@Injectable()
export class PopupsBannersService {
  constructor(
    @InjectModel(StoreCampaign.name) private readonly model: Model<StoreCampaignDocument>,
    private readonly databaseService: DatabaseService,
    @Optional() @Inject(forwardRef(() => CustomerSegmentsService)) private readonly segments?: CustomerSegmentsService,
    @Optional() @Inject(forwardRef(() => NewsletterService)) private readonly newsletter?: NewsletterService,
  ) {}

  /** A discount code shown after sign-up must be a real, live code of THIS store (a typo is never put in front of shoppers). */
  private async assertCodes(storeId: string, design: any) {
    const repos: any = this.databaseService.repositories;
    for (const b of Array.isArray(design?.blocks) ? design.blocks : []) {
      const code = b?.type === 'email_form' ? String(b.props?.successCode ?? '').trim().toUpperCase() : '';
      if (!code) continue;
      b.props.successCode = code;
      if (!(await repos.couponModel.exists({ storeId, code, scope: 'seller', isActive: true, isDelete: false }))) throw new BadRequestException(`"${code}" is not an active discount code in this store. Create it under Discounts first.`);
    }
  }

  /** A popup may only target a saved segment of ITS OWN store. */
  private async assertSegment(storeId: string, rules: any) {
    const id = rules?.audience?.segmentId;
    if (!id) return;
    const repos: any = this.databaseService.repositories;
    if (!(await repos.customerSegmentModel.exists({ _id: id, storeId }))) throw new BadRequestException('Customer segment not found for this store');
  }

  /**
   * Which of the live popups' target segments this signed-in customer belongs to (the storefront uses it to show a segment-targeted popup).
   * Looks at no more than 10 distinct segments; a segment that no longer exists is simply not matched.
   */
  async mySegmentMatches(storeId: string, customerId: string): Promise<{ segmentIds: string[] }> {
    if (!this.segments || !isValidObjectId(storeId) || !customerId) return { segmentIds: [] };
    const rows: any[] = await this.model.find({ storeId, status: 'live', 'rules.audience.segmentId': { $exists: true, $ne: null } }).select('rules.audience.segmentId').limit(100).lean();
    const wanted = [...new Set(rows.map((r) => String(r.rules?.audience?.segmentId ?? '')).filter((x) => /^[a-f0-9]{24}$/i.test(x)))].slice(0, 10);
    const out: string[] = [];
    for (const id of wanted) {
      try { if (await this.segments.isMember(storeId, id, customerId)) out.push(id); } catch { /* one broken segment must not hide the others */ }
    }
    return { segmentIds: out };
  }

  private async own(storeId: string, sellerId: string) {
    await verifyStoreOwnershipOrForbidden(this.databaseService.repositories.storeModel, storeId, sellerId);
  }

  private oid(id: string) {
    if (!isValidObjectId(id)) throw new NotFoundException('Popup not found');
    return id;
  }

  /** The list needs only the summary, not every block of every design. */
  async list(storeId: string, sellerId: string) {
    await this.own(storeId, sellerId);
    const rows = await this.model.find({ storeId }).sort({ updatedAt: -1 }).limit(MAX_CAMPAIGNS_PER_STORE).select('name kind status stats rules.schedule rules.trigger rules.pages updatedAt publishedAt design.blocks design.background design.shape').lean();
    return {
      success: true,
      data: rows.map((r: any) => ({
        _id: String(r._id), name: r.name, kind: r.kind, status: r.status, stats: r.stats ?? { views: 0, clicks: 0, closes: 0, conversions: 0 },
        schedule: r.rules?.schedule ?? {}, trigger: r.rules?.trigger ?? 'load', pages: r.rules?.pages ?? 'all', updatedAt: r.updatedAt, publishedAt: r.publishedAt ?? null,
        blockCount: Array.isArray(r.design?.blocks) ? r.design.blocks.length : 0,
        bgColor: r.design?.background?.color ?? null, bgImage: r.design?.background?.image ?? null,
      })),
    };
  }

  async get(storeId: string, sellerId: string, id: string) {
    await this.own(storeId, sellerId);
    const doc = await this.model.findOne({ _id: this.oid(id), storeId }).lean();
    if (!doc) throw new NotFoundException('Popup not found');
    return { success: true, data: this.view(doc) };
  }

  async create(storeId: string, sellerId: string, body: { name?: unknown; kind?: unknown; design?: unknown; rules?: unknown }) {
    await this.own(storeId, sellerId);
    if ((await this.model.countDocuments({ storeId })) >= MAX_CAMPAIGNS_PER_STORE) throw new BadRequestException('This store has reached the safety limit of saved popups. Delete old ones first.');
    const clean = cleanCampaignInput(body, false);
    await this.assertSegment(storeId, clean.rules);
    await this.assertCodes(storeId, clean.design);
    const doc = await this.model.create({ storeId, name: clean.name, kind: clean.kind, design: clean.design, rules: clean.rules, status: 'draft' });
    return { success: true, data: this.view(doc.toObject()) };
  }

  async update(storeId: string, sellerId: string, id: string, body: { name?: unknown; kind?: unknown; design?: unknown; rules?: unknown }) {
    await this.own(storeId, sellerId);
    const clean = cleanCampaignInput(body, true);
    await this.assertSegment(storeId, clean.rules);
    await this.assertCodes(storeId, clean.design);
    const set: Record<string, unknown> = {};
    for (const k of ['name', 'kind', 'design', 'rules'] as const) if (clean[k] !== undefined) set[k] = clean[k];
    if (!Object.keys(set).length) throw new BadRequestException('Nothing to change');
    const doc = await this.model.findOneAndUpdate({ _id: this.oid(id), storeId }, { $set: set }, { new: true }).lean();
    if (!doc) throw new NotFoundException('Popup not found');
    if ((doc as any).status === 'live') StorefrontCachePurgeService.purge(storeId);
    return { success: true, data: this.view(doc) };
  }

  async setStatus(storeId: string, sellerId: string, id: string, status: string) {
    await this.own(storeId, sellerId);
    if (!CAMPAIGN_STATUSES.includes(status as (typeof CAMPAIGN_STATUSES)[number])) throw new BadRequestException('Status must be draft, live or paused');
    const set: Record<string, unknown> = { status };
    if (status === 'live') set.publishedAt = new Date();
    const doc = await this.model.findOneAndUpdate({ _id: this.oid(id), storeId }, { $set: set }, { new: true }).lean();
    if (!doc) throw new NotFoundException('Popup not found');
    StorefrontCachePurgeService.purge(storeId);
    return { success: true, data: this.view(doc) };
  }

  async duplicate(storeId: string, sellerId: string, id: string) {
    await this.own(storeId, sellerId);
    if ((await this.model.countDocuments({ storeId })) >= MAX_CAMPAIGNS_PER_STORE) throw new BadRequestException('This store has reached the safety limit of saved popups. Delete old ones first.');
    const src: any = await this.model.findOne({ _id: this.oid(id), storeId }).lean();
    if (!src) throw new NotFoundException('Popup not found');
    const copy = await this.model.create({ storeId, name: `${src.name} (copy)`.slice(0, 120), kind: src.kind, design: src.design, rules: src.rules, status: 'draft' });
    return { success: true, data: this.view(copy.toObject()) };
  }

  async remove(storeId: string, sellerId: string, id: string) {
    await this.own(storeId, sellerId);
    const res = await this.model.deleteOne({ _id: this.oid(id), storeId });
    if (!res.deletedCount) throw new NotFoundException('Popup not found');
    StorefrontCachePurgeService.purge(storeId);
    return { success: true };
  }

  /** Public (storefront): live campaigns only, no counters. Schedule and audience are judged in the visitor's browser. */
  async listPublic(storeId: string, country: string | null = null) {
    if (!isValidObjectId(storeId)) return { success: true, data: [] };
    const rows = await this.model.find({ storeId, status: 'live' }).sort({ publishedAt: -1 }).limit(100).select('kind design rules updatedAt').lean();
    const here = country ? country.toUpperCase() : null;
    // schedules ("from 9 am") are the STORE's clock, so the page needs the store's time zone, not the visitor's
    const store: any = await this.databaseService.repositories.storeModel.findById(storeId).select('timezone country').lean();
    return {
      success: true,
      timeZone: resolveStoreTimeZone(store),
      data: rows
        // country targeting is decided on the server (the visitor's country is not known to the page); an unknown country never matches a targeted popup
        .filter((r: any) => { const list: string[] = r.rules?.audience?.countries ?? []; return !list.length || (!!here && list.includes(here)); })
        .map((r: any) => ({ id: String(r._id), kind: r.kind, design: hideSuccessCodes(r.design ?? {}), rules: r.rules ?? {}, v: new Date(r.updatedAt).getTime() })),
    };
  }

  /** Storefront: someone typed their email in a popup's sign-up form. Subscribes them (double opt-in applies when the store uses it) and returns the code to show. */
  async subscribe(storeId: string, id: string, email: unknown) {
    if (!isValidObjectId(storeId) || !isValidObjectId(id)) throw new NotFoundException('Popup not found');
    const address = typeof email === 'string' ? email.trim() : '';
    if (!address || address.length > 254 || !isEmail(address)) throw new BadRequestException('Enter a valid email address');
    const doc: any = await this.model.findOne({ _id: id, storeId, status: 'live' }).select('design.blocks').lean();
    const form = (doc?.design?.blocks ?? []).find((b: any) => b?.type === 'email_form');
    if (!doc || !form || !this.newsletter) throw new NotFoundException('This form is not available');
    const res: any = await this.newsletter.subscribe(address, { storeId, source: 'store_popup' });
    return { success: true, message: res?.message, data: { pendingConfirmation: !!res?.data?.pendingConfirmation, discountCode: form.props?.successCode ?? null } };
  }

  /** A counter tick from the storefront. Unknown, paused or foreign ids are ignored silently. */
  async recordEvent(storeId: string, id: string, type: string) {
    const field = EVENT_FIELD[type];
    if (!field || !isValidObjectId(id) || !isValidObjectId(storeId)) return { success: true };
    await this.model.updateOne({ _id: id, storeId, status: 'live' }, { $inc: { [`stats.${field}`]: 1 } });
    return { success: true };
  }

  /** A fresh block id for a client that needs one (kept here so ids stay unpredictable-free of collisions). */
  static newId() { return randomBytes(5).toString('hex'); }

  private view(doc: any) {
    return {
      _id: String(doc._id), name: doc.name, kind: doc.kind, status: doc.status, design: doc.design ?? {}, rules: doc.rules ?? {},
      stats: doc.stats ?? { views: 0, clicks: 0, closes: 0, conversions: 0 }, updatedAt: doc.updatedAt, publishedAt: doc.publishedAt ?? null,
    };
  }
}
