/* eslint-disable prettier/prettier */
import { returnedPortion, wholeLineReturned } from '../common/return-quantity.util';
import { diffFields } from '@/activity-log/activity-log-format.util';
import { Injectable, BadRequestException, NotFoundException, ForbiddenException, Optional } from '@nestjs/common';
import { StoreCreditService } from '@/store-credit/store-credit.service';
import { DatabaseService } from '@/database/databaseservice';
import { ActivityLogService } from '@/activity-log/activity-log.service';
import { UpdateProgramDto } from './dto/update-program.dto';
import { UpdateEarningRulesDto } from './dto/update-earning-rules.dto';
import { UpdateTiersDto } from './dto/update-tiers.dto';
import { CreateRewardDto } from './dto/create-reward.dto';
import { UpdateRewardDto } from './dto/update-reward.dto';
import { AwardPointsDto } from './dto/award-points.dto';
import type { LoyaltyTransactionType } from './schemas/loyalty-transaction.schema';
import { EntitlementsService } from '@/platform-plans/entitlements.service';
import { NotificationsService } from '@/notifications/notifications.service';
import { NOTIFICATION_TYPES } from '@/notifications/notification.types';
import { randomBytes } from 'crypto';
import { formatStoreDate, loadStoreClock, storeDayKey } from '@/common/store-timezone.util';
import { storefrontOrigin } from '@/common/storefront-origin.util';
import { isValidObjectId } from 'mongoose';
import type { CustomerEmailEvent } from '../notifications/customer-email-events';

const EARN_TYPES: LoyaltyTransactionType[] = ['purchase', 'signup', 'social', 'review', 'referral', 'birthday'];
export const SOCIAL_NETWORKS = ['instagram', 'facebook', 'tiktok'] as const;
export type SocialNetwork = (typeof SOCIAL_NETWORKS)[number];
/** How long before points run out the customer is warned. */
const EXPIRY_WARNING_DAYS = 30;
/** A birthday must have been saved this long before the day itself, or points start the next year. */
const BIRTHDAY_NOTICE_DAYS = 30;
const DAY_MS = 24 * 3600 * 1000;
// How long a redeemed reward's voucher code stays claimable at checkout —
// generous enough that "redeem now, check out later" is never punished, but
// bounded so an abandoned redemption doesn't sit as a forever-valid code.
const REWARD_VOUCHER_VALIDITY_DAYS = 60;

function generateVoucherCode(): string {
  return `RWD${randomBytes(4).toString('hex').toUpperCase()}`;
}

@Injectable()
export class LoyaltyService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly activityLogService: ActivityLogService,
    private readonly entitlementsService: EntitlementsService,
    private readonly notificationsService: NotificationsService,
    @Optional() private readonly storeCreditService?: StoreCreditService,
  ) {}

  private get r() {
    return this.databaseService.repositories;
  }

  private async verifyStoreOwnership(storeId: string, sellerId: string) {
    const store = await this.r.storeModel.findOne({ _id: storeId, sellerId, isDelete: false });
    if (!store) throw new ForbiddenException('Store not found or unauthorized');
    return store;
  }

  private round(n: number) {
    return Math.round(n);
  }

  // ── PROGRAM SETTINGS ──────────────────────────────────────────────────────

  async getOrCreateProgram(storeId: string) {
    let program = await this.r.loyaltyProgramModel.findOne({ storeId });
    if (!program) {
      program = await this.r.loyaltyProgramModel.create({ storeId });
    }
    return program;
  }

  async getProgram(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(storeId, sellerId);
    return { success: true, data: await this.getOrCreateProgram(storeId) };
  }

  async updateProgram(sellerId: string, storeId: string, dto: UpdateProgramDto) {
    await this.verifyStoreOwnership(storeId, sellerId);

    // Platform-plan feature gate — Loyalty & Rewards is a Business+ tier feature.
    if (dto.isEnabled === true) {
      await this.entitlementsService.assertFeatureAllowed(storeId, 'loyaltyProgramAllowed', 'The Loyalty & Rewards program');
    }

    const program = await this.getOrCreateProgram(storeId);

    const programBefore = { isEnabled: program.isEnabled, pointsExpiryMonths: program.pointsExpiryMonths };
    if (dto.isEnabled !== undefined) program.isEnabled = dto.isEnabled;
    if (dto.pointsExpiryMonths !== undefined) program.pointsExpiryMonths = dto.pointsExpiryMonths;
    await program.save();
    const programChanges = diffFields(programBefore, { isEnabled: program.isEnabled, pointsExpiryMonths: program.pointsExpiryMonths }, ['isEnabled', 'pointsExpiryMonths']);

    this.activityLogService.log({
      storeId, category: 'loyalty', action: 'program_settings_updated',
      description: dto.isEnabled !== undefined ? `Loyalty program ${dto.isEnabled ? 'enabled' : 'disabled'}` : 'Program settings updated',
      actorId: sellerId, actorRole: 'seller',
      metadata: programChanges.length ? { changes: programChanges } : null,
    });

    return { success: true, message: 'Program updated', data: program };
  }

  async updateEarningRules(sellerId: string, storeId: string, dto: UpdateEarningRulesDto) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const program = await this.getOrCreateProgram(storeId);

    if (dto.pointsPerDollar !== undefined) program.pointsPerDollar = dto.pointsPerDollar;
    if (dto.pointsPerReview !== undefined) program.pointsPerReview = dto.pointsPerReview;
    if (dto.pointsPerReferral !== undefined) program.pointsPerReferral = dto.pointsPerReferral;
    if (dto.pointsPerSignup !== undefined) program.pointsPerSignup = dto.pointsPerSignup;
    for (const key of ['showRewardsButton', 'rewardsButtonPosition', 'socialFollowPoints', 'instagramUrl', 'facebookUrl', 'tiktokUrl'] as const) {
      if (dto[key] !== undefined) (program as any)[key] = dto[key];
    }
    if (dto.referralFriendDiscount !== undefined) program.referralFriendDiscount = dto.referralFriendDiscount;
    if (dto.referralFriendDiscountType !== undefined) program.referralFriendDiscountType = dto.referralFriendDiscountType;
    if (program.referralFriendDiscountType === 'percentage_discount' && program.referralFriendDiscount > 100) {
      throw new BadRequestException('A percentage discount cannot be more than 100');
    }
    if (dto.birthdayBonusPoints !== undefined) program.birthdayBonusPoints = dto.birthdayBonusPoints;
    await program.save();

    this.activityLogService.log({
      storeId, category: 'loyalty', action: 'earning_rules_updated',
      description: 'Points earning rules updated', actorId: sellerId, actorRole: 'seller',
    });

    return { success: true, message: 'Earning rules updated', data: program };
  }

  async updateTiers(sellerId: string, storeId: string, dto: UpdateTiersDto) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const program = await this.getOrCreateProgram(storeId);

    const sorted = [...dto.tiers].sort((a, b) => a.minPoints - b.minPoints);
    program.tiers = sorted as any;
    await program.save();

    // tier thresholds changed — every member's tier may now be wrong, recompute them all
    const members = await this.r.loyaltyMemberModel.find({ storeId });
    await Promise.all(members.map(m => {
      m.currentTier = this.computeTier(m.lifetimePoints, sorted);
      return m.save();
    }));

    this.activityLogService.log({
      storeId, category: 'loyalty', action: 'tiers_updated',
      description: `${sorted.length} tier(s) configured`, actorId: sellerId, actorRole: 'seller',
    });

    return { success: true, message: 'Tiers updated', data: program };
  }

  private computeTier(lifetimePoints: number, tiers: { name: string; minPoints: number }[]): string | null {
    const eligible = tiers.filter(t => lifetimePoints >= t.minPoints).sort((a, b) => b.minPoints - a.minPoints);
    return eligible[0]?.name ?? null;
  }

  // ── MEMBERS & LEDGER ──────────────────────────────────────────────────────

  /**
   * One database write, so awards arriving together never overwrite each other. Only taking back points for returned goods
   * may push a balance below zero (the customer already spent them); they cannot redeem again until it is positive.
   */
  private async changeBalance(storeId: string, userId: string, points: number, isEarn: boolean, mayGoNegative: boolean): Promise<any> {
    const sum = { $add: [{ $ifNull: ['$pointsBalance', 0] }, points] };
    const run = () => this.r.loyaltyMemberModel.findOneAndUpdate(
      { storeId, userId },
      [{ $set: {
        // A manual debit stops at zero, and never "repairs" a balance that is already below it.
        pointsBalance: mayGoNegative ? sum : { $max: [{ $min: [0, { $ifNull: ['$pointsBalance', 0] }] }, sum] },
        lifetimePoints: { $add: [{ $ifNull: ['$lifetimePoints', 0] }, isEarn ? points : 0] },
        currentTier: { $ifNull: ['$currentTier', null] },
        lastActivityAt: new Date(),
      } }],
      { upsert: true, new: true, updatePipeline: true },
    );
    try {
      return await run();
    } catch (e: any) {
      if (e?.code !== 11000) throw e; // two first awards created the member together
      return await run();
    }
  }

  /**
   * Single entry point for every point-earning or point-losing event.
   * Earn types (purchase/review/referral/birthday) grow lifetimePoints (and can raise tier).
   * redeem/expire/adjustment only move the spendable balance — they never affect tier.
   */
  async awardPoints(storeId: string, userId: string, type: LoyaltyTransactionType, points: number, opts: { orderId?: string; description?: string; multiplier?: number } = {}) {
    const program = await this.getOrCreateProgram(storeId);
    // A switched-off program earns nothing, but points given for goods that came back are still taken away.
    const takingBack = type === 'adjustment' && points < 0 && !!opts.orderId;
    if (!program.isEnabled && !takingBack) return null;
    if (points === 0) return null;

    const isEarn = EARN_TYPES.includes(type);
    const member = await this.changeBalance(storeId, userId, points, isEarn, takingBack);
    const previousTier = member.currentTier;
    if (isEarn) {
      const tier = this.computeTier(member.lifetimePoints, program.tiers as any);
      if (tier !== previousTier) {
        await this.r.loyaltyMemberModel.updateOne({ _id: member._id }, { $set: { currentTier: tier } });
        member.currentTier = tier;
      }
    }

    const tx = await this.r.loyaltyTransactionModel.create({
      storeId, memberId: String(member._id), userId, type, points,
      orderId: opts.orderId ?? null,
      multiplier: opts.multiplier ?? 1,
      balanceAfter: member.pointsBalance,
      description: opts.description ?? null,
    });

    this.activityLogService.log({
      storeId, category: 'loyalty', action: `points_${type}`,
      description: opts.description ?? `${points > 0 ? '+' : ''}${points} points (${type})`,
      actorId: userId, actorRole: 'user', targetId: String(member._id), targetType: 'loyalty_member',
    });

    if (isEarn && points > 0) {
      if (member.currentTier && member.currentTier !== previousTier) {
        await this.giveEntryBonus(storeId, userId, member, program);
        this.notificationsService.notify({
          recipientId: userId,
          recipientRole: 'user',
          storeId,
          type: NOTIFICATION_TYPES.LOYALTY_TIER_UPGRADE,
          title: `You've reached ${member.currentTier} tier!`,
          body: `Congrats — your loyalty tier was upgraded to ${member.currentTier}.`,
          data: { storeId, tier: member.currentTier },
          email: await this.customerEmail(storeId, userId, 'loyalty_vip_level', { tierName: member.currentTier, pointsBalance: String(member.pointsBalance) }),
        }).catch(() => {});
      } else {
        this.notificationsService.notify({
          recipientId: userId,
          recipientRole: 'user',
          storeId,
          type: NOTIFICATION_TYPES.LOYALTY_POINTS_EARNED,
          title: 'Points earned',
          body: `You earned ${points} loyalty point${points === 1 ? '' : 's'}.`,
          data: { storeId, points },
          email: await this.customerEmail(storeId, userId, 'loyalty_points_earned', { points: String(points), pointsBalance: String(member.pointsBalance) }),
        }).catch(() => {});
      }
    }

    return tx;
  }

  /** True when the store's CURRENT plan still includes loyalty. The program flag alone is not enough: a store that
   *  downgraded from Grow must stop earning (the points already earned stay on the customers' balances). Never throws,
   *  because earning runs inside order completion and must not break it. */
  private async planAllowsLoyalty(storeId: string): Promise<boolean> {
    try {
      return !!(await this.entitlementsService.getLimits(storeId)).loyaltyProgramAllowed;
    } catch {
      return false;
    }
  }

  /** Once per customer, when their account is first confirmed. */
  async awardSignupPoints(storeId: string, userId: string) {
    const program = await this.getOrCreateProgram(storeId);
    if (!program.isEnabled || !(program.pointsPerSignup > 0)) return null;
    if (!(await this.planAllowsLoyalty(storeId))) return null;
    if (!(await this.claimOnce(storeId, userId, { signupAwardedAt: null }, { signupAwardedAt: new Date() }))) return null;
    return this.awardPoints(storeId, userId, 'signup', program.pointsPerSignup, { description: 'Welcome — account created' });
  }

  // ── REFERRALS ─────────────────────────────────────────────────────────────

  /** The customer's share code, made the first time they ask for their link. */
  async getMyReferralCode(storeId: string, userId: string) {
    const program = await this.getOrCreateProgram(storeId);
    if (!program.isEnabled || !(program.pointsPerReferral > 0 || program.referralFriendDiscount > 0)) {
      throw new BadRequestException('This store does not have a referral program right now.');
    }
    await this.entitlementsService.assertFeatureAllowed(storeId, 'loyaltyProgramAllowed', 'The Loyalty & Rewards program');
    for (let i = 0; i < 3; i++) {
      const member: any = await this.r.loyaltyMemberModel.findOne({ storeId, userId }).select('referralCode').lean();
      if (member?.referralCode) return { success: true, data: { code: member.referralCode } };
      try {
        await this.claimOnce(storeId, userId, { referralCode: null }, { referralCode: randomBytes(4).toString('hex').toUpperCase() });
      } catch (e: any) {
        if (e?.code !== 11000) throw e;
      }
    }
    throw new BadRequestException('Could not create your link, please try again');
  }

  /** A new customer who arrived through a friend's link: remember who sent them and give the welcome reward. */
  async claimReferral(storeId: string, userId: string, rawCode: string) {
    const program = await this.getOrCreateProgram(storeId);
    if (!program.isEnabled || !(await this.planAllowsLoyalty(storeId))) throw new BadRequestException('This store does not have a referral program right now.');
    const code = String(rawCode ?? '').trim().toUpperCase();
    const referrer: any = code ? await this.r.loyaltyMemberModel.findOne({ storeId, referralCode: code }).select('userId').lean() : null;
    if (!referrer) throw new BadRequestException('This referral link is not valid');
    if (referrer.userId === userId) throw new BadRequestException('You cannot use your own referral link');

    const [me, friend]: any[] = await Promise.all([
      this.r.userModel.findById(userId).select('isGuest storeId createdAt phone').lean(),
      this.r.userModel.findById(referrer.userId).select('phone').lean(),
    ]);
    if (!me || me.isGuest || me.storeId !== storeId) throw new BadRequestException('Create an account to use a referral link');
    const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '').slice(-9);
    if (digits(me.phone).length >= 7 && digits(me.phone) === digits(friend?.phone)) throw new BadRequestException('You cannot use your own referral link');
    const tooOld = me.createdAt && Date.now() - new Date(me.createdAt).getTime() > 30 * DAY_MS;
    if (tooOld || (await this.r.orderModel.countDocuments({ userId, 'sellerOrders.storeId': storeId }))) {
      throw new BadRequestException('Referral links are only for new customers');
    }
    if (!(await this.claimOnce(storeId, userId, { referredBy: null }, { referredBy: referrer.userId }))) {
      throw new BadRequestException('You have already used a referral link');
    }

    let voucherCode: string | null = null;
    if (program.referralFriendDiscount > 0) {
      const voucher = await this.r.rewardVoucherModel.create({
        storeId, userId, rewardId: 'referral', code: generateVoucherCode(),
        type: program.referralFriendDiscountType, discountValue: program.referralFriendDiscount,
        expiresAt: new Date(Date.now() + REWARD_VOUCHER_VALIDITY_DAYS * DAY_MS),
      });
      voucherCode = voucher.code;
    }
    return { success: true, message: 'Welcome! Your friend\'s link is applied.', data: { voucherCode } };
  }

  /** The friend's first completed order pays the referrer, once. */
  private async rewardReferrer(storeId: string, userId: string, orderId: string, points: number) {
    if (!(points > 0)) return;
    const friend: any = await this.r.loyaltyMemberModel.findOneAndUpdate(
      { storeId, userId, referredBy: { $type: 'string' }, referralRewardedAt: null },
      { $set: { referralRewardedAt: new Date(), referralOrderId: orderId, referralPointsGiven: points } },
    ).lean();
    if (friend?.referredBy) await this.awardPoints(storeId, friend.referredBy, 'referral', points, { orderId, description: 'A friend you referred placed their first order' });
  }

  /** The friend sent the whole first order back: the referral points go back too. */
  private async revokeReferral(storeId: string, userId: string, orderId: string) {
    const friend: any = await this.r.loyaltyMemberModel.findOneAndUpdate(
      { storeId, userId, referralOrderId: orderId, referralPointsGiven: { $gt: 0 } },
      { $set: { referralPointsGiven: 0 } },
    ).lean();
    if (friend?.referralPointsGiven > 0 && friend.referredBy) {
      await this.awardPoints(storeId, friend.referredBy, 'adjustment', -friend.referralPointsGiven, { orderId, description: 'A referred order was returned' });
    }
  }

  /** Marks a member (creating one if needed) only when `when` still holds. False = someone else already did. */
  private async claimOnce(storeId: string, userId: string, when: Record<string, unknown>, set: Record<string, unknown>, addTo?: Record<string, unknown>): Promise<boolean> {
    try {
      const update = addTo ? { $addToSet: addTo } : { $set: set };
      const res: any = await this.r.loyaltyMemberModel.updateOne({ storeId, userId, ...when }, update, { upsert: true });
      return (res.modifiedCount ?? 0) > 0 || (res.upsertedCount ?? 0) > 0;
    } catch (e: any) {
      if (e?.code === 11000) return false; // the member exists and no longer matches
      throw e;
    }
  }

  /** The customer saves (or changes) their birthday. */
  async setMyBirthday(storeId: string, userId: string, month: number, day: number) {
    const days = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(day) || day < 1 || day > days[month - 1]) {
      throw new BadRequestException('Choose a real date');
    }
    const birthday = `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const current: any = await this.r.loyaltyMemberModel.findOne({ storeId, userId }).select('birthday').lean();
    // Saving the same date again must not restart the 30 days.
    if (current?.birthday !== birthday) {
      await this.r.loyaltyMemberModel.updateOne({ storeId, userId }, { $set: { birthday, birthdaySetAt: new Date() } }, { upsert: true });
    }
    return { success: true, message: 'Birthday saved', data: { birthday } };
  }

  /** Gives today's birthday points, in each store's own time zone. Safe to run many times a day. */
  async awardBirthdayPoints(now = new Date()): Promise<number> {
    const programs: any[] = await this.r.loyaltyProgramModel.find({ isEnabled: true, birthdayBonusPoints: { $gt: 0 } }).lean();
    let given = 0;
    for (const program of programs) {
      if (!(await this.planAllowsLoyalty(program.storeId))) continue;
      const today = storeDayKey(now, await loadStoreClock(this.r.storeModel, program.storeId));
      const monthDay = today.slice(5);
      const year = Number(today.slice(0, 4));
      // Born on 29 February: celebrated on the 28th in other years.
      const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
      const days = monthDay === '02-28' && !leap ? ['02-28', '02-29'] : [monthDay];
      const due: any = {
        storeId: program.storeId, birthday: { $in: days },
        birthdaySetAt: { $lte: new Date(now.getTime() - BIRTHDAY_NOTICE_DAYS * DAY_MS) },
        $or: [{ birthdayAwardedAt: null }, { birthdayAwardedAt: { $lt: new Date(now.getTime() - 360 * DAY_MS) } }],
      };
      const members: any[] = await this.r.loyaltyMemberModel.find(due).select('userId').lean();
      for (const m of members) {
        const claim: any = await this.r.loyaltyMemberModel.updateOne({ _id: m._id, ...due }, { $set: { birthdayAwardedAt: now } });
        if (!claim.modifiedCount) continue;
        await this.awardPoints(program.storeId, m.userId, 'birthday', program.birthdayBonusPoints, { description: 'Happy birthday!' });
        given++;
      }
    }
    return given;
  }

  /** Called by RatingService after a verified-purchase review with a star rating is created. */
  async awardReviewPoints(storeId: string, userId: string) {
    const program = await this.getOrCreateProgram(storeId);
    if (!program.isEnabled || program.pointsPerReview <= 0) return null;
    if (!(await this.planAllowsLoyalty(storeId))) return null;
    return this.awardPoints(storeId, userId, 'review', program.pointsPerReview, { description: 'Verified purchase review' });
  }

  /** The store's own customer email for a loyalty event (the store switches it on/off and edits it). Never throws. */
  private async customerEmail(storeId: string, userId: string, event: CustomerEmailEvent, vars: Record<string, string>) {
    try {
      const [user, store]: any[] = await Promise.all([
        this.r.userModel.findById(userId).select('name').lean(),
        this.r.storeModel.findById(storeId).select('slug primaryDomain').lean(),
      ]);
      if (!store) return undefined;
      const rewardsUrl = `${storefrontOrigin(store)}/loyalty`;
      // `subject`/`html` are only used if the store's template cannot be built.
      return {
        subject: 'Your rewards were updated', html: `<p><a href="${rewardsUrl}">View your rewards</a></p>`,
        event, vars: { ...vars, customerName: user?.name ?? '', rewardsUrl }, cta: { label: 'View your rewards', url: rewardsUrl },
      };
    } catch {
      return undefined;
    }
  }

  // ── SOCIAL FOLLOW ─────────────────────────────────────────────────────────

  async claimSocialFollow(storeId: string, userId: string, network: SocialNetwork) {
    const program = await this.getOrCreateProgram(storeId);
    if (!program.isEnabled || !(program.socialFollowPoints > 0) || !program[`${network}Url`] || !(await this.planAllowsLoyalty(storeId))) {
      throw new BadRequestException('This store does not give points for that right now.');
    }
    if (!(await this.claimOnce(storeId, userId, { socialClaimed: { $ne: network } }, {}, { socialClaimed: network }))) {
      throw new BadRequestException('You already have the points for that.');
    }
    await this.awardPoints(storeId, userId, 'social', program.socialFollowPoints, { description: `Followed on ${network}` });
    return { success: true, message: 'Points added', data: { points: program.socialFollowPoints } };
  }

  /** What the floating storefront button needs; safe for anyone to read. */
  async getPublicProgram(storeId: string) {
    const program: any = await this.r.loyaltyProgramModel.findOne({ storeId }).lean();
    if (!program?.isEnabled || !program.showRewardsButton || !(await this.planAllowsLoyalty(storeId))) {
      return { success: true, data: { show: false } };
    }
    return {
      success: true,
      data: {
        show: true,
        position: program.rewardsButtonPosition ?? 'left',
        earn: {
          perCurrency: program.pointsPerDollar, review: program.pointsPerReview,
          signup: program.pointsPerSignup, birthday: program.birthdayBonusPoints,
          referral: program.pointsPerReferral,
        },
      },
    };
  }

  // ── CANCELLING A REDEEMED CODE ────────────────────────────────────────────

  /** The seller cancels an unused code; the customer gets the points back. */
  async cancelVoucher(sellerId: string, storeId: string, voucherId: string) {
    await this.verifyStoreOwnership(storeId, sellerId);
    if (!isValidObjectId(voucherId)) throw new NotFoundException('Voucher not found');
    const voucher: any = await this.r.rewardVoucherModel.findOneAndUpdate(
      { _id: voucherId, storeId, status: 'active', isDelete: false }, { $set: { status: 'cancelled' } },
    ).lean();
    if (!voucher) throw new BadRequestException('Only a code that has not been used can be cancelled');
    let points = 0;
    if (voucher.rewardId !== 'referral') {
      const reward: any = await this.r.rewardModel.findById(voucher.rewardId).select('pointsCost').lean();
      points = voucher.pointsSpent ?? reward?.pointsCost ?? 0;
      await this.r.rewardModel.updateOne({ _id: voucher.rewardId, redeemedCount: { $gt: 0 } }, { $inc: { redeemedCount: -1 } });
    }
    if (points > 0) {
      // Straight to the balance, also when the program has since been switched off; it never counts towards a level.
      const member = await this.changeBalance(storeId, voucher.userId, points, false, false);
      await this.r.loyaltyTransactionModel.create({
        storeId, memberId: String(member._id), userId: voucher.userId, type: 'adjustment', points,
        balanceAfter: member.pointsBalance, description: `Reward code ${voucher.code} cancelled, points returned`,
      });
    }
    this.activityLogService.log({
      storeId, category: 'loyalty', action: 'voucher_cancelled',
      description: `Reward code ${voucher.code} cancelled (${points} points returned)`, actorId: sellerId, actorRole: 'seller',
    });
    return { success: true, message: points > 0 ? `Code cancelled, ${points} points returned` : 'Code cancelled' };
  }

  private tierOf(program: { tiers?: any[] }, name: string | null): any {
    return (program.tiers ?? []).find(t => t.name === name) ?? null;
  }

  /** Once per member per level, even if they drop out of it and come back. */
  private async giveEntryBonus(storeId: string, userId: string, member: any, program: { tiers?: any[] }) {
    const bonus = this.tierOf(program, member.currentTier)?.entryBonusPoints ?? 0;
    if (!(bonus > 0)) return;
    const claim: any = await this.r.loyaltyMemberModel.updateOne(
      { _id: member._id, rewardedTiers: { $ne: member.currentTier } },
      { $addToSet: { rewardedTiers: member.currentTier } },
    );
    if (claim.modifiedCount) await this.awardPoints(storeId, userId, 'tier_bonus', bonus, { description: `Welcome to ${member.currentTier}` });
  }

  /** Called by OrdersService when a sub-order is marked completed — computes the points from the store's own rate. */
  /** `multiplier` (default 1x) — subscribers with a loyalty_multiplier benefit earn more per dollar. */
  async awardPurchasePoints(storeId: string, userId: string, orderId: string, subtotal: number, multiplier = 1) {
    const program = await this.getOrCreateProgram(storeId);
    if (!program.isEnabled) return null;
    if (!(await this.planAllowsLoyalty(storeId))) return null;
    await this.rewardReferrer(storeId, userId, orderId, program.pointsPerReferral);
    if (await this.r.loyaltyTransactionModel.findOne({ storeId, orderId, type: 'purchase' }).lean()) return null;
    // The level the customer is in before this order decides its multiplier.
    const member: any = await this.r.loyaltyMemberModel.findOne({ storeId, userId }).select('currentTier').lean();
    multiplier *= Math.max(1, this.tierOf(program, member?.currentTier ?? null)?.pointsMultiplier ?? 1);
    const points = Math.round(await this.keptAmount(storeId, orderId, subtotal) * program.pointsPerDollar * multiplier);
    if (points <= 0) return null;
    const description = multiplier > 1
      ? `Order #${orderId} completed (${multiplier}x member bonus)`
      : `Order #${orderId} completed`;
    return this.awardPoints(storeId, userId, 'purchase', points, { orderId, description, multiplier });
  }

  /**
   * Called from the refund flow — deducts points for a refunded order without touching tier/lifetime
   * status (a tier already earned isn't revoked by a later partial refund). Uses the store's current
   * pointsPerDollar rate as an approximation of what was originally earned on refundAmount.
   */
  async clawbackPurchasePoints(storeId: string, userId: string, orderId: string, refundAmount: number) {
    const program = await this.getOrCreateProgram(storeId);
    // Never more than this order actually gave, minus what was already taken back.
    const rows: any[] = await this.r.loyaltyTransactionModel.find({ storeId, userId, orderId }).select('type points multiplier').lean();
    const multiplier = rows.find(t => t.type === 'purchase')?.multiplier ?? 1;
    const earned = rows.filter(t => t.type === 'purchase').reduce((n, t) => n + t.points, 0);
    const takenBack = rows.filter(t => t.type === 'adjustment' && t.points < 0).reduce((n, t) => n - t.points, 0);
    const everything = await this.allSentBack(storeId, orderId, refundAmount);
    if (everything) await this.revokeReferral(storeId, userId, orderId);
    // Everything sent back: exactly what the order gave, even if the earning rate has changed since (as Smile.io does).
    const points = everything
      ? earned - takenBack
      : Math.min(Math.round(refundAmount * program.pointsPerDollar * multiplier), earned - takenBack);
    if (points <= 0) return null;
    return this.awardPoints(storeId, userId, 'adjustment', -points, { orderId, description: `Refund adjustment — Order #${orderId}` });
  }

  private async allSentBack(storeId: string, orderId: string, amount: number): Promise<boolean> {
    const order: any = await this.r.orderModel.findById(orderId).select('sellerOrders').lean();
    const so = order?.sellerOrders?.find((s: any) => s.storeId === storeId);
    if (!so) return false;
    const items: any[] = so.items ?? [];
    return amount >= (so.subtotal || 0) - 0.005
      || (items.length > 0 && items.every((i) => i.status === 'cancelled' || i.status === 'refunded' || wholeLineReturned(i)));
  }

  /** The order's subtotal without lines that were cancelled or sent back before the points were given. */
  private async keptAmount(storeId: string, orderId: string, subtotal: number): Promise<number> {
    const order: any = await this.r.orderModel.findById(orderId).select('sellerOrders').lean();
    const so = order?.sellerOrders?.find((s: any) => s.storeId === storeId);
    const gone = (so?.items ?? [])
      .filter((i: any) => i.status === 'cancelled' || i.status === 'refunded' || i.returnStatus === 'refunded')
      .reduce((n: number, i: any) => n + ((i.status === 'cancelled' || i.status === 'refunded' ? i : returnedPortion(i)).totalPrice || 0), 0);
    return Math.max(0, subtotal - gone);
  }

  /** Seller manually credits/debits a member — covers birthday/referral bonuses until those flows are automated. */
  async manualAward(sellerId: string, storeId: string, memberId: string, dto: AwardPointsDto) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const member = await this.r.loyaltyMemberModel.findOne({ _id: memberId, storeId });
    if (!member) throw new NotFoundException('Member not found');

    const tx = await this.awardPoints(storeId, member.userId, dto.type, dto.points, { description: dto.description });
    return { success: true, message: 'Points awarded', data: tx };
  }

  async getMembers(sellerId: string, storeId: string, query: any) {
    await this.verifyStoreOwnership(storeId, sellerId);

    const page = parseInt(query.page) || 1;
    const limit = parseInt(query.limit) || 20;
    const skip = (page - 1) * limit;

    const total = await this.r.loyaltyMemberModel.countDocuments({ storeId });
    const members = await this.r.loyaltyMemberModel.find({ storeId }).sort({ lifetimePoints: -1 }).skip(skip).limit(limit).lean();

    const users = await this.r.userModel.find({ _id: { $in: members.map(m => m.userId) } }).select('name email').lean();
    const userMap = new Map(users.map(u => [String(u._id), u]));

    const enriched = members.map(m => ({ ...m, user: userMap.get(m.userId) ?? null }));

    return { success: true, data: { pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }, members: enriched } };
  }

  async getMemberTransactions(sellerId: string, storeId: string, memberId: string, query: any) {
    await this.verifyStoreOwnership(storeId, sellerId);

    const page = parseInt(query.page) || 1;
    const limit = parseInt(query.limit) || 20;
    const skip = (page - 1) * limit;

    const filter = { storeId, memberId };
    const total = await this.r.loyaltyTransactionModel.countDocuments(filter);
    const transactions = await this.r.loyaltyTransactionModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean();

    return { success: true, data: { pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }, transactions } };
  }

  /** Buyer-facing — their own balance/tier for this store. */
  async getMyBalance(storeId: string, userId: string) {
    const program = await this.getOrCreateProgram(storeId);
    const member: any = (await this.r.loyaltyMemberModel.findOne({ storeId, userId }).lean())
      ?? { pointsBalance: 0, lifetimePoints: 0, currentTier: null };
    const nextTier = (program.tiers as any[])
      .filter(t => t.minPoints > member.lifetimePoints)
      .sort((a, b) => a.minPoints - b.minPoints)[0] ?? null;

    const multiplier = this.tierOf(program, member.currentTier)?.pointsMultiplier ?? 1;
    const links = Object.fromEntries(SOCIAL_NETWORKS.map(n => [n, (program as any)[`${n}Url`] ?? '']).filter(([, url]) => url));
    const social = program.socialFollowPoints > 0 && Object.keys(links).length
      ? { points: program.socialFollowPoints, links, claimed: member.socialClaimed ?? [] }
      : null;
    const referralOn = program.pointsPerReferral > 0 || program.referralFriendDiscount > 0;
    const referral = referralOn ? {
      points: program.pointsPerReferral,
      friendDiscount: program.referralFriendDiscount,
      friendDiscountType: program.referralFriendDiscountType,
      code: member.referralCode ?? null,
      friendsJoined: await this.r.loyaltyMemberModel.countDocuments({ storeId, referredBy: userId }),
    } : null;
    return {
      success: true,
      data: {
        tiers: (program.tiers as any[]).map(t => ({
          name: t.name, minPoints: t.minPoints, benefits: t.benefits ?? [],
          pointsMultiplier: t.pointsMultiplier ?? 1, entryBonusPoints: t.entryBonusPoints ?? 0,
        })),
        multiplier,
        referral,
        social,
        pointsBalance: member.pointsBalance,
        lifetimePoints: member.lifetimePoints,
        currentTier: member.currentTier,
        programEnabled: !!program.isEnabled,
        birthday: member.birthday ?? null,
        // "Ways to earn", for the storefront.
        earn: {
          perCurrency: program.pointsPerDollar * multiplier, review: program.pointsPerReview,
          signup: program.pointsPerSignup, birthday: program.birthdayBonusPoints,
        },
        nextTier: nextTier ? { name: nextTier.name, pointsNeeded: nextTier.minPoints - member.lifetimePoints } : null,
      },
    };
  }

  // ── REWARDS CATALOG ───────────────────────────────────────────────────────

  async createReward(sellerId: string, storeId: string, dto: CreateRewardDto) {
    await this.verifyStoreOwnership(storeId, sellerId);
    await this.entitlementsService.assertFeatureAllowed(storeId, 'loyaltyProgramAllowed', 'The Loyalty & Rewards program');

    this.assertRewardMakesSense(dto);

    const reward = await this.r.rewardModel.create({
      storeId, name: dto.name, description: dto.description ?? null,
      pointsCost: dto.pointsCost, type: dto.type,
      discountValue: dto.discountValue ?? null, productId: dto.productId ?? null,
      stockLimit: dto.stockLimit ?? null,
    });

    this.activityLogService.log({
      storeId, category: 'loyalty', action: 'reward_created',
      description: `${dto.name} — ${dto.pointsCost} points`, actorId: sellerId, actorRole: 'seller',
      targetId: String(reward._id), targetType: 'reward',
    });

    return { success: true, message: 'Reward created', data: reward };
  }

  private assertRewardMakesSense(r: { type: string; discountValue?: number | null; productId?: string | null }) {
    const value = Number(r.discountValue);
    if (r.type === 'free_product' && !r.productId) throw new BadRequestException('Choose the free product for this reward');
    if (['fixed_discount', 'store_credit', 'incremental_discount'].includes(r.type) && !(value > 0)) throw new BadRequestException('Enter an amount greater than 0');
    if (r.type === 'percentage_discount' && !(value > 0 && value <= 100)) throw new BadRequestException('Enter a percentage between 1 and 100');
  }

  /** The buyer's reward codes that can still be used. */
  async getMyVouchers(storeId: string, userId: string) {
    const rows: any[] = await this.r.rewardVoucherModel
      .find({ storeId, userId, status: 'active', isDelete: false, expiresAt: { $gt: new Date() } }).sort({ createdAt: -1 }).limit(20).lean();
    const rewards: any[] = rows.length ? await this.r.rewardModel.find({ _id: { $in: rows.map(v => v.rewardId).filter(id => id !== 'referral') } }).select('name').lean() : [];
    const names = new Map(rewards.map(x => [String(x._id), x.name]));
    return { success: true, data: rows.map(v => ({ code: v.code, type: v.type, value: v.discountValue, name: v.rewardId === 'referral' ? 'Welcome reward' : names.get(v.rewardId) ?? 'Reward', expiresAt: v.expiresAt })) };
  }

  async getRewards(storeId: string, activeOnly = false) {
    const filter: any = { storeId, isDelete: false };
    if (activeOnly) filter.isActive = true;
    const rewards = await this.r.rewardModel.find(filter).sort({ pointsCost: 1 }).lean();
    return { success: true, data: rewards };
  }

  /** Seller's own management view — includes inactive rewards so they can be re-enabled. */
  async getRewardsForSeller(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(storeId, sellerId);
    return this.getRewards(storeId, false);
  }

  async updateReward(sellerId: string, storeId: string, rewardId: string, dto: UpdateRewardDto) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const reward = await this.r.rewardModel.findOne({ _id: rewardId, storeId, isDelete: false });
    if (!reward) throw new NotFoundException('Reward not found');

    const rewardBefore = reward.toObject();
    this.assertRewardMakesSense({ ...rewardBefore, ...dto } as any);
    Object.assign(reward, dto);
    await reward.save();
    const rewardChanges = diffFields(rewardBefore, reward.toObject(), Object.keys(dto));

    this.activityLogService.log({
      storeId, category: 'loyalty', action: 'reward_updated',
      description: `${reward.name} updated`, actorId: sellerId, actorRole: 'seller',
      targetId: rewardId, targetType: 'reward',
      metadata: rewardChanges.length ? { changes: rewardChanges } : null,
    });

    return { success: true, message: 'Reward updated', data: reward };
  }

  async deleteReward(sellerId: string, storeId: string, rewardId: string) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const reward = await this.r.rewardModel.findOne({ _id: rewardId, storeId, isDelete: false });
    if (!reward) throw new NotFoundException('Reward not found');

    reward.isDelete = true;
    reward.isActive = false;
    await reward.save();

    this.activityLogService.log({
      storeId, category: 'loyalty', action: 'reward_deleted',
      description: `${reward.name} deleted`, actorId: sellerId, actorRole: 'seller',
      targetId: rewardId, targetType: 'reward',
    });

    return { success: true, message: 'Reward deleted' };
  }

  /**
   * Buyer redeems points for a reward. Balance deduction and stock decrement are each
   * done as single atomic conditional updates (no ACID transaction across the two —
   * matching this codebase's existing convention of compensating actions over Mongo
   * sessions). If stock runs out after points were deducted, the points are refunded.
   */
  async redeemReward(storeId: string, userId: string, rewardId: string, stepsInput?: number) {
    await this.entitlementsService.assertFeatureAllowed(storeId, 'loyaltyProgramAllowed', 'The Loyalty & Rewards program');
    if (!(await this.getOrCreateProgram(storeId)).isEnabled) throw new BadRequestException('This store\'s rewards program is not active right now.');
    const reward = await this.r.rewardModel.findOne({ _id: rewardId, storeId, isActive: true, isDelete: false });
    if (!reward) throw new NotFoundException('Reward not found or inactive');

    // "Choose your amount": the buyer spends N steps; every other reward is exactly one.
    const steps = reward.type === 'incremental_discount' ? Math.max(1, Math.floor(Number(stepsInput) || 1)) : 1;
    const cost = reward.pointsCost * steps;
    const value = reward.discountValue == null ? null : Math.round(reward.discountValue * steps * 100) / 100;

    const member = await this.r.loyaltyMemberModel.findOneAndUpdate(
      { storeId, userId, pointsBalance: { $gte: cost } },
      { $inc: { pointsBalance: -cost }, $set: { lastActivityAt: new Date() } },
      { new: true },
    );
    if (!member) throw new BadRequestException('Insufficient points balance');

    if (reward.stockLimit !== null) {
      const stockOk = await this.r.rewardModel.findOneAndUpdate(
        { _id: rewardId, $expr: { $lt: ['$redeemedCount', '$stockLimit'] } },
        { $inc: { redeemedCount: 1 } },
      );
      if (!stockOk) {
        // compensating action — refund the points we just deducted
        await this.r.loyaltyMemberModel.updateOne({ _id: member._id }, { $inc: { pointsBalance: cost } });
        throw new BadRequestException('Reward is out of stock');
      }
    } else {
      await this.r.rewardModel.updateOne({ _id: rewardId }, { $inc: { redeemedCount: 1 } });
    }

    const tx = await this.r.loyaltyTransactionModel.create({
      storeId, memberId: String(member._id), userId, type: 'redeem', points: -cost,
      balanceAfter: member.pointsBalance, description: `Redeemed: ${reward.name}`,
    });

    // Points were spent and the catalog decremented above, but neither of
    // those actually lets the buyer claim the reward's real-world benefit —
    // that's this voucher. Redeemable exactly once, at this store's
    // checkout, by this same buyer (see CheckoutService.applyCoupon's
    // reward-voucher fallback).
    // Store credit has no code: it lands on the customer's balance and checkout uses it from there.
    if (reward.type === 'store_credit') {
      try {
        if (!this.storeCreditService) throw new BadRequestException('Store credit is not available');
        await this.storeCreditService.adjust(storeId, userId, { amount: value as number, note: `Reward: ${reward.name}` }, { actorId: userId, actorRole: 'user' });
      } catch (e) {
        await this.r.loyaltyMemberModel.updateOne({ _id: member._id }, { $inc: { pointsBalance: cost } });
        await this.r.loyaltyTransactionModel.deleteOne({ _id: tx._id });
        await this.r.rewardModel.updateOne({ _id: rewardId }, { $inc: { redeemedCount: -1 } });
        throw e;
      }
      return { success: true, message: 'Store credit added', data: { transaction: tx, remainingBalance: member.pointsBalance, voucherCode: null, voucherExpiresAt: null, storeCredit: value } };
    }

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + REWARD_VOUCHER_VALIDITY_DAYS);
    let voucher: any = null;
    for (let attempt = 0; attempt < 3 && !voucher; attempt++) {
      try {
        voucher = await this.r.rewardVoucherModel.create({
          storeId, userId, rewardId, code: generateVoucherCode(),
          type: reward.type === 'incremental_discount' ? 'fixed_discount' : reward.type,
          pointsSpent: cost,
          discountValue: value, productId: reward.productId, expiresAt,
        });
      } catch (e: any) {
        if (e?.code !== 11000) throw e; // duplicate code — regenerate and retry
      }
    }
    if (!voucher) throw new BadRequestException('Could not generate a redemption code, please try again');

    this.activityLogService.log({
      storeId, category: 'loyalty', action: 'reward_redeemed',
      description: `${reward.name} — ${cost} points`, actorId: userId, actorRole: 'user',
      targetId: rewardId, targetType: 'reward',
    });

    return {
      success: true,
      message: 'Reward redeemed',
      data: { transaction: tx, remainingBalance: member.pointsBalance, voucherCode: voucher.code, voucherExpiresAt: voucher.expiresAt },
    };
  }

  // ── SELLER: ISSUED VOUCHERS ────────────────────────────────────────────────

  /** Seller-facing visibility into every RewardVoucher issued for their
   *  store's rewards — closes a real gap where a redemption silently
   *  vanished from view once `redeemReward` issued the code: the seller had
   *  no way to see which vouchers are still outstanding vs. already
   *  used/expired. Read-only — a voucher's own lifecycle transition
   *  (used/expired) is still driven entirely by CheckoutService/
   *  PaymentService at redemption time, never by the seller directly. */
  async listVouchers(sellerId: string, storeId: string, query: any) {
    await this.verifyStoreOwnership(storeId, sellerId);

    const page = parseInt(query.page) || 1;
    const limit = parseInt(query.limit) || 20;
    const skip = (page - 1) * limit;

    const filter: Record<string, unknown> = { storeId };
    if (query.status && ['active', 'used', 'expired', 'cancelled'].includes(query.status)) {
      filter.status = query.status;
    }

    const total = await this.r.rewardVoucherModel.countDocuments(filter);
    const vouchers = await this.r.rewardVoucherModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean();

    const rewardIds = [...new Set(vouchers.map(v => v.rewardId))];
    const userIds = [...new Set(vouchers.map(v => v.userId))];
    const [rewards, users] = await Promise.all([
      this.r.rewardModel.find({ _id: { $in: rewardIds.filter(id => id !== 'referral') } }).select('name').lean(),
      this.r.userModel.find({ _id: { $in: userIds } }).select('name email').lean(),
    ]);
    const rewardMap = new Map(rewards.map((r: any) => [String(r._id), r]));
    const userMap = new Map(users.map((u: any) => [String(u._id), u]));

    // A voucher past its `expiresAt` still shows `status: 'active'` in the DB
    // until something actually redeems/rejects it at checkout — surface that
    // honestly here instead of making the seller cross-reference the date
    // themselves against "today."
    const now = new Date();
    const enriched = vouchers.map((v: any) => ({
      ...v,
      isExpired: v.status === 'active' && new Date(v.expiresAt) < now,
      reward: v.rewardId === 'referral' ? { name: 'Referral welcome reward' } : rewardMap.get(v.rewardId) ?? null,
      user: userMap.get(v.userId) ?? null,
    }));

    return {
      success: true,
      data: { pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }, vouchers: enriched },
    };
  }

  // ── EXPIRY (scheduled) ────────────────────────────────────────────────────

  /** Expires balances for members inactive longer than the program's pointsExpiryMonths. Run monthly. */
  async expireInactivePoints() {
    const programs = await this.r.loyaltyProgramModel.find({ isEnabled: true, pointsExpiryMonths: { $ne: null } });

    for (const program of programs) {
      // A saved 0 (from before it was refused) must never wipe everyone's points.
      if (!((program.pointsExpiryMonths as number) >= 1)) continue;
      const cutoff = new Date();
      cutoff.setMonth(cutoff.getMonth() - (program.pointsExpiryMonths as number));
      await this.warnOfExpiry(program.storeId, program.pointsExpiryMonths as number, cutoff);

      const stale = await this.r.loyaltyMemberModel.find({
        storeId: program.storeId, lastActivityAt: { $lt: cutoff }, pointsBalance: { $gt: 0 },
      });

      for (const member of stale) {
        const expiring = member.pointsBalance;
        member.pointsBalance = 0;
        await member.save();

        await this.r.loyaltyTransactionModel.create({
          storeId: program.storeId, memberId: String(member._id), userId: member.userId,
          type: 'expire', points: -expiring, balanceAfter: 0,
          description: `${expiring} points expired after ${program.pointsExpiryMonths} months of inactivity`,
        });
      }
    }
  }

  /** Once per quiet period: tell customers whose points run out within a month. */
  private async warnOfExpiry(storeId: string, months: number, cutoff: Date) {
    const soon = new Date(cutoff.getTime() + EXPIRY_WARNING_DAYS * DAY_MS);
    const members: any[] = await this.r.loyaltyMemberModel.find({
      storeId, pointsBalance: { $gt: 0 }, lastActivityAt: { $gte: cutoff, $lt: soon },
      $expr: { $or: [{ $eq: [{ $ifNull: ['$expiryWarnedAt', null] }, null] }, { $lt: ['$expiryWarnedAt', '$lastActivityAt'] }] },
    }).select('userId pointsBalance lastActivityAt').lean();
    if (!members.length) return;
    const clock = await loadStoreClock(this.r.storeModel, storeId);
    for (const member of members) {
      await this.r.loyaltyMemberModel.updateOne({ _id: member._id }, { $set: { expiryWarnedAt: new Date() } });
      const expires = new Date(member.lastActivityAt);
      expires.setMonth(expires.getMonth() + months);
      const expiryDate = formatStoreDate(expires, clock);
      this.notificationsService.notify({
        recipientId: member.userId, recipientRole: 'user', storeId, type: NOTIFICATION_TYPES.LOYALTY_POINTS_EXPIRING,
        title: 'Your points expire soon',
        body: `${member.pointsBalance} points expire on ${expiryDate}.`,
        data: { storeId, points: member.pointsBalance },
        email: await this.customerEmail(storeId, member.userId, 'loyalty_points_expiring', { pointsBalance: String(member.pointsBalance), expiryDate }),
      }).catch(() => {});
    }
  }

  // ── OVERVIEW (dashboard) ──────────────────────────────────────────────────

  async getOverview(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const { loyaltyMemberModel, loyaltyTransactionModel, loyaltyProgramModel, orderModel } = this.r;

    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const program = await loyaltyProgramModel.findOne({ storeId });
    const programMembers = await loyaltyMemberModel.countDocuments({ storeId });

    const [pointsIssued30d, pointsRedeemedTotal, activityByType] = await Promise.all([
      loyaltyTransactionModel.aggregate([
        { $match: { storeId, points: { $gt: 0 }, createdAt: { $gte: thirtyDaysAgo } } },
        { $group: { _id: null, total: { $sum: '$points' } } },
      ]),
      loyaltyTransactionModel.aggregate([
        { $match: { storeId, type: 'redeem' } },
        { $group: { _id: null, total: { $sum: '$points' } } },
      ]),
      loyaltyTransactionModel.aggregate([
        { $match: { storeId, createdAt: { $gte: thirtyDaysAgo } } },
        { $group: { _id: '$type', total: { $sum: '$points' } } },
      ]),
    ]);

    const memberUserIds = await loyaltyMemberModel.distinct('userId', { storeId });
    const revenueFromMembers = memberUserIds.length
      ? await orderModel.aggregate([
          { $match: { userId: { $in: memberUserIds }, isDelete: false, createdAt: { $gte: thirtyDaysAgo } } },
          { $unwind: '$sellerOrders' },
          { $match: { 'sellerOrders.storeId': storeId, 'sellerOrders.status': 'completed' } },
          { $group: { _id: null, total: { $sum: '$sellerOrders.subtotal' } } },
        ])
      : [];

    const tierCounts = await loyaltyMemberModel.aggregate([
      { $match: { storeId } },
      { $group: { _id: '$currentTier', count: { $sum: 1 } } },
    ]);
    const memberDistribution = (program?.tiers as any[] ?? []).map(t => {
      const found = tierCounts.find(c => c._id === t.name);
      const count = found?.count ?? 0;
      return { tier: t.name, members: count, percent: programMembers > 0 ? this.round((count / programMembers) * 100) : 0 };
    });

    const pointsActivity: Record<string, number> = {};
    for (const row of activityByType) pointsActivity[row._id] = row.total;

    return {
      success: true,
      data: {
        programEnabled: program?.isEnabled ?? false,
        programMembers,
        pointsIssuedLast30Days: pointsIssued30d[0]?.total ?? 0,
        pointsRedeemedTotal: Math.abs(pointsRedeemedTotal[0]?.total ?? 0),
        revenueFromMembersLast30Days: revenueFromMembers[0]?.total ?? 0,
        memberDistribution,
        pointsActivityLast30Days: pointsActivity,
      },
    };
  }
}
