/* eslint-disable prettier/prettier */
import { Injectable, ConflictException, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '@/database/databaseservice';
import { ActivityLogService } from '@/activity-log/activity-log.service';
import { CreateCanonicalRuleDto } from '../dto/create-canonical-rule.dto';
import { UpdateCanonicalRuleDto } from '../dto/update-canonical-rule.dto';
import { assertSafeSeoDestination, storeSeoHosts } from './seo-url-safety.util';
import { matchesCanonicalPattern, normalizeCanonicalPattern, patternSpecificity } from './seo-canonical-pattern.util';
import { StorefrontCachePurgeService } from '@/storefront/storefront-cache-purge.service';

@Injectable()
export class SeoCanonicalService {
  constructor(
    private readonly db: DatabaseService,
    private readonly activityLog: ActivityLogService,
  ) {}

  private get model() {
    return this.db.repositories.seoCanonicalRuleModel;
  }

  async create(storeId: string | null, dto: CreateCanonicalRuleDto, actor: { id: string; name?: string; role?: string }) {
    assertSafeSeoDestination(dto.canonicalUrl, await storeSeoHosts(this.db, storeId), 'The preferred address');
    const pathPattern = normalizeCanonicalPattern(dto.pathPattern);

    // The database keeps one row per pattern even after a delete, so a deleted rule is brought back instead of blocking the pattern forever.
    const existing: any = await this.model.findOne({ storeId, pathPattern });
    if (existing && !existing.isDelete) throw new ConflictException(`You already have a rule for ${pathPattern}. Edit that rule instead of adding another.`);

    let rule: any;
    if (existing) {
      existing.isDelete = false;
      existing.canonicalUrl = dto.canonicalUrl;
      existing.isActive = dto.isActive ?? true;
      rule = await existing.save();
    } else {
      rule = await this.model.create({ storeId, pathPattern, canonicalUrl: dto.canonicalUrl, isActive: dto.isActive ?? true });
    }

    await this.activityLog.log({
      storeId: storeId ?? undefined,
      category: 'seo',
      action: 'seo_canonical_rule_created',
      description: `Canonical rule created: ${pathPattern} → ${dto.canonicalUrl}`,
      actorId: actor.id,
      actorName: actor.name ?? null,
      actorRole: actor.role ?? null,
      targetId: rule._id.toString(),
      targetType: 'seo_canonical_rule',
    });
    if (storeId) StorefrontCachePurgeService.purge(storeId);

    return rule;
  }

  async list(storeId: string | null, query: { page?: number; limit?: number }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const filter = { storeId, isDelete: false };

    const [items, total] = await Promise.all([
      this.model.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.model.countDocuments(filter),
    ]);

    return { items, pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
  }

  async update(storeId: string | null, ruleId: string, dto: UpdateCanonicalRuleDto, actor: { id: string; name?: string; role?: string }) {
    const rule = await this.findOwned(storeId, ruleId);
    if (dto.canonicalUrl) assertSafeSeoDestination(dto.canonicalUrl, await storeSeoHosts(this.db, storeId), 'The preferred address');
    if (dto.pathPattern !== undefined) {
      dto.pathPattern = normalizeCanonicalPattern(dto.pathPattern);
      if (dto.pathPattern !== (rule as any).pathPattern) {
        const clash = await this.model.findOne({ storeId, pathPattern: dto.pathPattern, _id: { $ne: ruleId } });
        if (clash && !(clash as any).isDelete) throw new ConflictException(`You already have a rule for ${dto.pathPattern}. Edit that rule instead.`);
        if (clash) throw new ConflictException(`${dto.pathPattern} was used by a rule you deleted earlier. Add it as a new rule to bring it back, then change this one.`);
      }
    }

    Object.assign(rule, dto);
    await rule.save();

    await this.activityLog.log({
      storeId: storeId ?? undefined,
      category: 'seo',
      action: 'seo_canonical_rule_updated',
      actorId: actor.id,
      actorName: actor.name ?? null,
      actorRole: actor.role ?? null,
      targetId: ruleId,
      targetType: 'seo_canonical_rule',
    });
    if (storeId) StorefrontCachePurgeService.purge(storeId);

    return rule;
  }

  async delete(storeId: string | null, ruleId: string, actor: { id: string; name?: string; role?: string }) {
    const rule = await this.findOwned(storeId, ruleId);
    rule.isDelete = true;
    rule.isActive = false;
    await rule.save();

    await this.activityLog.log({
      storeId: storeId ?? undefined,
      category: 'seo',
      action: 'seo_canonical_rule_deleted',
      actorId: actor.id,
      actorName: actor.name ?? null,
      actorRole: actor.role ?? null,
      targetId: ruleId,
      targetType: 'seo_canonical_rule',
    });
    if (storeId) StorefrontCachePurgeService.purge(storeId);

    return { success: true };
  }

  /** Used by SeoResolutionService when resolving a filter/pagination path with no product/category/store entity behind it directly. */
  async resolveForPath(storeId: string | null, path: string): Promise<string | null> {
    return (await this.pathResolver(storeId))(path);
  }

  /** The same rules read once, for callers that check many paths (the sitemap). */
  async pathResolver(storeId: string | null): Promise<(path: string) => string | null> {
    const rules = await this.model.find({ storeId, isActive: true, isDelete: false }).lean();
    // Several rules can fit one page: the most specific wins ("/collections/sale" over "/collections/:handle"), not whichever was saved first.
    const ordered = [...rules].sort((a, b) => patternSpecificity((b as any).pathPattern) - patternSpecificity((a as any).pathPattern));
    return (path: string) => {
      const match = ordered.find((r) => matchesCanonicalPattern(path, (r as any).pathPattern));
      return match ? (match as any).canonicalUrl : null;
    };
  }

  private async findOwned(storeId: string | null, ruleId: string) {
    const rule = await this.model.findOne({ _id: ruleId, storeId, isDelete: false });
    if (!rule) throw new NotFoundException('Canonical rule not found.');
    return rule;
  }
}
