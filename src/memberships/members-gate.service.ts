import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { EntitlementsService } from '../platform-plans/entitlements.service';
import { AccessPlan, AccessPlanDocument } from './membership.schema';
import { MembershipsService } from './memberships.service';

/** Who is asking: the decoded token of the caller (null / undefined = a visitor who is not signed in). */
export interface Viewer { userId?: string | null; role?: string | null; storeId?: string | null }

export interface GatePlan { id: string; name: string }

/**
 * "Members only" for pages and products. ONE place decides whether a caller may see / buy something that is tied to a
 * membership plan, so the page endpoint, the cart and the checkout can never disagree.
 */
@Injectable()
export class MembersGateService {
  constructor(
    private readonly db: DatabaseService,
    private readonly memberships: MembershipsService,
    private readonly entitlements: EntitlementsService,
    @InjectModel(AccessPlan.name) private readonly planModel: Model<AccessPlanDocument>,
  ) {}

  /** The active plan with this id in this store, or null (a plan that was archived or deleted no longer opens anything new). */
  async plan(storeId: string, planId: string | null | undefined): Promise<GatePlan | null> {
    if (!planId || !/^[a-f0-9]{24}$/i.test(String(planId))) return null;
    const p: any = await this.planModel.findOne({ _id: planId, storeId, status: 'active' }).select('name').lean().catch(() => null);
    return p ? { id: String(p._id), name: String(p.name) } : null;
  }

  /**
   * Throws a readable 400 unless `planId` may be used to lock content of this store: it must be an active plan of the store,
   * the store's Solvexo plan must include memberships, and (for a product) the product must not be the very thing that sells a plan,
   * or nobody could ever become a member. Returns the plan.
   */
  async assertCanLockWith(storeId: string, planId: string, opts: { productId?: string } = {}): Promise<GatePlan> {
    await this.entitlements.assertFeatureAllowed(storeId, 'digitalMembershipsAllowed', 'Members-only content');
    const plan = await this.plan(storeId, planId);
    if (!plan) throw new BadRequestException('Pick one of your active membership plans');
    if (opts.productId) {
      const sellsPlan = await this.planModel.exists({ storeId, productId: String(opts.productId) });
      if (sellsPlan) throw new BadRequestException('This product is what people buy to become a member, so it cannot be members-only itself');
    }
    return plan;
  }

  /** May this caller see the members-only content of `storeId`? The store's own team and admins always can (to build and check it). */
  async canView(storeId: string, planId: string, viewer: Viewer | null | undefined): Promise<boolean> {
    if (!viewer?.userId || !viewer.role) return false;
    if (viewer.role === 'admin') return true;
    if (viewer.role === 'staff') return String(viewer.storeId ?? '') === String(storeId);
    if (viewer.role === 'seller') {
      const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, sellerId: String(viewer.userId), isDelete: false }).select('_id').lean().catch(() => null);
      return !!store;
    }
    if (viewer.role !== 'user') return false;
    return this.memberships.hasPlanAccess(storeId, String(viewer.userId), String(planId));
  }

  /** For checkout / cart: a buyer who is not a member of the plan cannot buy a members-only product. */
  async assertCanBuy(storeId: string, planId: string, buyerId: string, productName: string): Promise<void> {
    const ok = buyerId ? await this.memberships.hasPlanAccess(storeId, String(buyerId), String(planId)) : false;
    if (ok) return;
    const plan = await this.plan(storeId, planId);
    throw new ForbiddenException(`"${productName}" is for members only. Join ${plan ? `"${plan.name}"` : 'the membership'} to buy it.`);
  }
}
