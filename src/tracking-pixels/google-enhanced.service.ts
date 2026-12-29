/* eslint-disable prettier/prettier */
import { toCountryCode } from '@/common/country-code.util';
import { Injectable } from '@nestjs/common';
import { isValidObjectId } from 'mongoose';
import { DatabaseService } from '@/database/databaseservice';
import { resolveBuyerStoreScope } from '@/common/store-scope.util';
import { normEmail, normPhone } from './meta-capi.util';
import { buyerEmail, loadPurchaseContext } from './purchase-context.util';

/** The shape Google's tag takes in gtag('set', 'user_data', ...). Plain text: the tag normalises and hashes it itself. */
export interface GoogleUserData {
  email?: string;
  phone_number?: string;
  address?: { first_name: string; last_name: string; street?: string; city?: string; region?: string; postal_code: string; country: string };
}

const text = (v: unknown, max = 120): string => String(v ?? '').trim().slice(0, max);

/** Google's rule: an address only counts with first name, last name, postal code and country. */
export function buildGoogleUserData(buyer: any, addr: any, storeCountry?: string | null): GoogleUserData {
  const out: GoogleUserData = {};
  const email = normEmail(buyerEmail(buyer)); if (email) out.email = email;
  // Only a real 2-letter ISO code counts: a country NAME must never be cut down to its first two letters ("Pakistan" is not "PA").
  // A saved country NAME is looked up, never cut down to its first two letters ("Pakistan" is PK, not "PA").
  const country = toCountryCode(text(addr?.country, 60)) || toCountryCode(storeCountry) || '';
  // E.164 needs the leading "+": normPhone already prefixes the right dial code or refuses a number it cannot place.
  const phone = normPhone(addr?.phoneNumber ?? buyer?.phone, country || storeCountry); if (phone) out.phone_number = `+${phone}`;
  const parts = text(addr?.recipientName ?? buyer?.name).split(/\s+/).filter(Boolean);
  const postal = text(addr?.zipCode, 20);
  if (parts.length >= 2 && postal && country) {
    out.address = {
      first_name: parts[0], last_name: parts[parts.length - 1], postal_code: postal, country,
      ...(addr?.addressLine1 ? { street: text(addr.addressLine1, 200) } : {}),
      ...(addr?.city ? { city: text(addr.city) } : {}),
      ...(addr?.state ? { region: text(addr.state) } : {}),
    };
  }
  return out;
}

/**
 * Google Ads "enhanced conversions for web": the browser attaches the buyer's own details to the conversion it already sends.
 * The browser has no email and no country at that point, so it asks here. Only for the caller's own fresh orders, only when the
 * seller switched it on (it is the seller's choice and needs Google's terms accepted in their Ads account), nothing is stored.
 */
@Injectable()
export class GoogleEnhancedService {
  constructor(private readonly db: DatabaseService) {}

  async userData(user: { userId: string; storeId?: string | null }, storeIdParam: string, rawOrderIds: unknown): Promise<{ success: true; data: GoogleUserData | null }> {
    const storeId = resolveBuyerStoreScope(user.storeId, storeIdParam);
    const orderIds = [...new Set((Array.isArray(rawOrderIds) ? rawOrderIds : []).map(String))];
    if (orderIds.length < 1 || orderIds.length > 5 || !orderIds.every(isValidObjectId)) return { success: true, data: null };

    const s: any = await this.db.repositories.trackingPixelSettingsModel.findOne({ storeId, isDelete: false }).select('googleAdsId googleAdsConversionLabel googleEnhancedConversions').lean();
    if (!s?.googleEnhancedConversions || !s.googleAdsId || !s.googleAdsConversionLabel) return { success: true, data: null };

    const loaded = await loadPurchaseContext(this.db, user.userId, storeId, orderIds, null);
    if (!loaded.ok) return { success: true, data: null };
    const data = buildGoogleUserData(loaded.ctx.buyer, loaded.ctx.addr, loaded.ctx.store?.country);
    return { success: true, data: data.email || data.phone_number || data.address ? data : null };
  }
}
