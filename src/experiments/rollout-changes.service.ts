/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { B2BCatalog } from '../b2b/b2b.schema';
import { DatabaseService } from '../database/databaseservice';
import { StorefrontCachePurgeService } from '../storefront/storefront-cache-purge.service';
import { StoreThemeService } from '../store-theme/store-theme.service';
import type { RolloutChanges } from './experiment.schema';

/**
 * The store-wide changes of a launch or event: another installed theme made live, discounts switched on/off and wholesale
 * catalogs switched on/off. `apply` remembers what was there before; `revert` puts exactly that back.
 */
@Injectable()
export class RolloutChangesService {
  private readonly logger = new Logger(RolloutChangesService.name);
  constructor(
    private readonly db: DatabaseService,
    @InjectModel(B2BCatalog.name) private readonly catalogs: Model<any>,
    @Optional() private readonly themes?: StoreThemeService,
  ) {}

  private get repo() { return this.db.repositories as any; }
  private async sellerId(storeId: string): Promise<string> {
    const s: any = await this.repo.storeModel.findOne({ _id: storeId }).select('sellerId').lean();
    return String(s?.sellerId ?? '');
  }
  private discountModel(type: 'automatic' | 'code') { return type === 'code' ? this.repo.couponModel : this.repo.automaticDiscountModel; }

  private async activeThemeId(storeId: string): Promise<string | null> {
    const list: any = await this.themes!.listInstalled(storeId, await this.sellerId(storeId));
    const rows: any[] = list?.data ?? list ?? [];
    const active = rows.find((t) => t.status === 'active');
    return active ? String(active._id) : null;
  }

  /** Everything named in the changes must belong to this store. */
  async assertOwn(storeId: string, changes: RolloutChanges): Promise<void> {
    for (const d of changes.discounts ?? []) {
      if (!(await this.discountModel(d.type).findOne({ _id: d.id, storeId, isDelete: false }).select('_id').lean())) throw new BadRequestException('One of the discounts no longer exists');
    }
    for (const c of changes.catalogs ?? []) {
      if (!(await this.catalogs.findOne({ _id: c.id, storeId, isDelete: false }).select('_id').lean())) throw new BadRequestException('One of the catalogs no longer exists');
    }
    if (changes.themeId) {
      const list: any = await this.themes?.listInstalled(storeId, await this.sellerId(storeId));
      const rows: any[] = list?.data ?? list ?? [];
      if (!rows.some((t) => String(t._id) === changes.themeId)) throw new BadRequestException('That theme is not installed on this store');
    }
  }

  private async setTheme(storeId: string, themeId: string) {
    await this.themes!.activateTheme(storeId, await this.sellerId(storeId), themeId);
    await StorefrontCachePurgeService.purge(storeId);
  }

  /** Returns what was there before. One failing change (deleted meanwhile) never stops the others. */
  async apply(storeId: string, changes: RolloutChanges): Promise<RolloutChanges> {
    const before: RolloutChanges = { themeId: null, discounts: [], catalogs: [] };
    for (const d of changes.discounts ?? []) {
      try {
        const model = this.discountModel(d.type);
        const cur: any = await model.findOne({ _id: d.id, storeId, isDelete: false }).select('isActive').lean();
        if (!cur) continue;
        await model.updateOne({ _id: d.id, storeId }, { $set: { isActive: d.on } });
        before.discounts!.push({ id: d.id, type: d.type, on: cur.isActive !== false });
      } catch (e: any) { this.logger.error(`Rollout discount ${d.id} of ${storeId}: ${e?.message}`); }
    }
    for (const c of changes.catalogs ?? []) {
      try {
        const cur: any = await this.catalogs.findOne({ _id: c.id, storeId, isDelete: false }).select('status').lean();
        if (!cur) continue;
        await this.catalogs.updateOne({ _id: c.id, storeId }, { $set: { status: c.on ? 'active' : 'draft' } });
        before.catalogs!.push({ id: c.id, on: cur.status === 'active' });
      } catch (e: any) { this.logger.error(`Rollout catalog ${c.id} of ${storeId}: ${e?.message}`); }
    }
    if (changes.themeId && Types.ObjectId.isValid(changes.themeId)) {
      try {
        const previous = await this.activeThemeId(storeId);
        if (previous !== changes.themeId) { await this.setTheme(storeId, changes.themeId); before.themeId = previous; }
      } catch (e: any) { this.logger.error(`Rollout theme of ${storeId}: ${e?.message}`); }
    }
    return before;
  }

  async revert(storeId: string, changes: RolloutChanges, before: RolloutChanges): Promise<void> {
    for (const d of before.discounts ?? []) {
      try { await this.discountModel(d.type).updateOne({ _id: d.id, storeId }, { $set: { isActive: d.on } }); } catch (e: any) { this.logger.error(`Rollback discount ${d.id} of ${storeId}: ${e?.message}`); }
    }
    for (const c of before.catalogs ?? []) {
      try { await this.catalogs.updateOne({ _id: c.id, storeId }, { $set: { status: c.on ? 'active' : 'draft' } }); } catch (e: any) { this.logger.error(`Rollback catalog ${c.id} of ${storeId}: ${e?.message}`); }
    }
    if (before.themeId) {
      try {
        // Only when the seller has not published another theme in the meantime.
        if ((await this.activeThemeId(storeId)) === changes.themeId) await this.setTheme(storeId, before.themeId);
      } catch (e: any) { this.logger.error(`Rollback theme of ${storeId}: ${e?.message}`); }
    }
  }
}
