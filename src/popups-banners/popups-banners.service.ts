import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { randomBytes } from 'crypto';
import { DatabaseService } from '../database/databaseservice';
import { resolveStoreTimeZone } from '../common/store-timezone.util';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { StorefrontCachePurgeService } from '../storefront/storefront-cache-purge.service';
import { CAMPAIGN_STATUSES, MAX_CAMPAIGNS_PER_STORE, cleanCampaignInput } from './campaign-validate.util';
import { StoreCampaign, StoreCampaignDocument } from './store-campaign.schema';

const EVENT_FIELD: Record<string, string> = { view: 'views', click: 'clicks', close: 'closes', convert: 'conversions' };

@Injectable()
export class PopupsBannersService {
  constructor(
    @InjectModel(StoreCampaign.name) private readonly model: Model<StoreCampaignDocument>,
    private readonly databaseService: DatabaseService,
  ) {}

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
    const doc = await this.model.create({ storeId, name: clean.name, kind: clean.kind, design: clean.design, rules: clean.rules, status: 'draft' });
    return { success: true, data: this.view(doc.toObject()) };
  }

  async update(storeId: string, sellerId: string, id: string, body: { name?: unknown; kind?: unknown; design?: unknown; rules?: unknown }) {
    await this.own(storeId, sellerId);
    const clean = cleanCampaignInput(body, true);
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
        .map((r: any) => ({ id: String(r._id), kind: r.kind, design: r.design ?? {}, rules: r.rules ?? {}, v: new Date(r.updatedAt).getTime() })),
    };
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
