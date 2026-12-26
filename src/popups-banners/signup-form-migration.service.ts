/* eslint-disable prettier/prettier */
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { randomBytes } from 'crypto';
import { DatabaseService } from '../database/databaseservice';
import { StorefrontCachePurgeService } from '../storefront/storefront-cache-purge.service';
import { cleanCampaignInput } from './campaign-validate.util';
import { StoreCampaign, StoreCampaignDocument } from './store-campaign.schema';

const bid = () => randomBytes(5).toString('hex');
const clip = (v: unknown, n: number) => String(v ?? '').trim().slice(0, n);

/** The popup (design + rules) that does what an old Growth -> Forms signup popup did. Pure, so it is easy to test. */
export function popupFromSignupForm(f: any): { name: string; kind: string; design: Record<string, unknown>; rules: Record<string, unknown> } {
  const blocks: any[] = [];
  const heading = clip(f.heading, 120);
  const body = clip(f.body, 300);
  if (heading) blocks.push({ id: bid(), type: 'heading', props: { text: heading, level: 'h2', align: 'center' } });
  if (body) blocks.push({ id: bid(), type: 'text', props: { text: body, align: 'center' } });
  const success = [clip(f.successHeading, 120), clip(f.successMessage, 300)].filter(Boolean).join(' ').slice(0, 300);
  blocks.push({
    id: bid(), type: 'email_form',
    props: {
      buttonLabel: clip(f.buttonLabel, 40) || 'Subscribe', placeholder: 'Your email address', layout: 'stack',
      ...(success ? { successText: success } : {}), ...(f.discountCode ? { successCode: String(f.discountCode).toUpperCase().slice(0, 40) } : {}),
    },
  });
  const delay = Number.isFinite(f.delaySeconds) ? Math.max(0, Math.min(60, Number(f.delaySeconds))) : 5;
  // the old form could use a delay AND exit intent; a popup has one trigger: the delay wins when there is one
  const trigger = f.exitIntent && delay === 0 ? 'exit' : 'delay';
  return {
    name: 'Email signup (from Forms)',
    kind: 'popup',
    design: {
      columns: 1, shape: 'rounded', width: 'sm', closeButton: { show: true }, shadow: 'medium',
      ...(f.teaser === false ? {} : { minimizable: true, teaserText: clip(f.teaserText, 60) || 'Get 10% off' }),
      blocks,
    },
    rules: {
      trigger, ...(trigger === 'delay' ? { delaySec: delay } : {}), pages: 'all', minPageViews: Math.max(1, Math.min(3, Number(f.showAfterPageViews) || 1)),
      frequency: { mode: 'once', afterConvert: 'never' }, audience: { devices: 'all' },
    },
  };
}

/**
 * One-time move of the old "Forms" signup popup into Popups & banners (the owner merged the two). At start-up every store whose old form is
 * ON gets an equivalent LIVE popup, its numbers carried over, and the old form is switched off in the same step so nobody sees two popups.
 * Safe to run on every start and on several servers: each old form is claimed atomically, and a failed copy gives the old form back.
 */
@Injectable()
export class SignupFormMigrationService implements OnModuleInit {
  private readonly log = new Logger(SignupFormMigrationService.name);

  constructor(
    @InjectModel(StoreCampaign.name) private readonly campaigns: Model<StoreCampaignDocument>,
    private readonly db: DatabaseService,
  ) {}

  async onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.SIGNUP_FORM_MIGRATION === 'off') return;
    // Never let a migration problem stop the API from starting.
    this.run().catch((e: any) => this.log.error(`signup form migration failed: ${e?.message}`));
  }

  async run(): Promise<{ moved: number; failed: number }> {
    const forms: any = (this.db.repositories as any).signupFormModel;
    const todo: any[] = await forms.find({ enabled: true, migratedToPopupsAt: null }).limit(2000).lean();
    let moved = 0; let failed = 0;
    for (const f of todo) {
      const claim = await forms.findOneAndUpdate({ _id: f._id, enabled: true, migratedToPopupsAt: null }, { $set: { migratedToPopupsAt: new Date(), enabled: false } }, { new: false }).lean();
      if (!claim) continue; // another server took it
      try {
        const p = popupFromSignupForm(claim);
        const clean = cleanCampaignInput(p, false);
        await this.campaigns.create({
          storeId: String(claim.storeId), name: clean.name, kind: clean.kind, design: clean.design, rules: clean.rules, status: 'live', publishedAt: new Date(),
          stats: { views: claim.views ?? 0, clicks: 0, closes: 0, conversions: claim.submissions ?? 0 },
        });
        StorefrontCachePurgeService.purge(String(claim.storeId));
        moved++;
      } catch (e: any) {
        failed++;
        this.log.error(`could not move signup form of store ${claim.storeId}: ${e?.message}`);
        await forms.updateOne({ _id: f._id }, { $set: { enabled: true, migratedToPopupsAt: null } }); // the store keeps its old popup
      }
    }
    if (moved || failed) this.log.warn(`Signup forms moved into Popups & banners: ${moved} moved, ${failed} failed`);
    return { moved, failed };
  }
}
