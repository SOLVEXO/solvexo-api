import { findTaxRegion, findTaxOverride, resolveItemTaxRate, type StoreTaxConfig, type TaxAddress, type TaxItemContext } from './tax-rules.util';

/**
 * Standard VAT rates (EU-27 + UK) for digital goods, checked against public rate tables in December 2026.
 * Rates change: a seller's own tax region or override for a country always wins over this table.
 */
export const DIGITAL_VAT_RATES: Record<string, number> = {
  AT: 20, BE: 21, BG: 20, HR: 25, CY: 19, CZ: 21, DK: 25, EE: 24, FI: 25.5, FR: 20, DE: 19, GR: 24, HU: 27, IE: 23,
  IT: 22, LV: 21, LT: 21, LU: 17, MT: 18, NL: 21, PL: 23, PT: 23, RO: 21, SK: 23, SI: 22, ES: 21, SE: 25, GB: 20,
};

/** Percentage for one DIGITAL item when the seller switched "EU and UK VAT" on. `countryCode` is ISO-2 of the buyer. */
export function digitalVatRate(cfg: StoreTaxConfig, countryCode: string, address: TaxAddress, item: TaxItemContext): number {
  if (item.taxable === false) return 0;
  const sellerHasOwnRate = !!findTaxRegion(cfg.taxRegions, address) || !!findTaxOverride(cfg, address, item);
  if (!sellerHasOwnRate && DIGITAL_VAT_RATES[countryCode] !== undefined) return DIGITAL_VAT_RATES[countryCode];
  return resolveItemTaxRate(cfg, address, item);
}
