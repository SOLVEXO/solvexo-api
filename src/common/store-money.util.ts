/* eslint-disable prettier/prettier */
import { getCurrencyDecimals, isRealCurrencyCode } from './currency-metadata.const';

/** The seller's "Price format" store setting. */
export type CurrencyDisplay = 'symbol' | 'code' | 'symbol_code';

// Same marks the storefront prints (solvexo-web utils/currency.ts). A currency not listed prints its code.
const SYMBOLS: Record<string, string> = {
  USD: '$', PKR: 'Rs', EUR: '€', GBP: '£', INR: '₹', CAD: 'CA$', AUD: 'AU$', JPY: '¥', CNY: '¥', KRW: '₩',
  THB: '฿', VND: '₫', IDR: 'Rp', MYR: 'RM', SGD: 'S$', HKD: 'HK$', NZD: 'NZ$', CHF: 'Fr', PLN: 'zł', TRY: '₺',
  ZAR: 'R', BRL: 'R$', MXN: 'Mex$', ILS: '₪', SAR: 'SR', QAR: 'QR', KWD: 'KD', BHD: 'BD', NGN: '₦', KES: 'KSh',
  PHP: '₱', BDT: '৳', LKR: 'Rs', NPR: 'Rs',
};

function amountText(amount: number, code: string): string {
  // Pakistani prices are written without paisas; a fraction (tax) is still shown rather than rounded away.
  const decimals = code === 'PKR' && Number.isInteger(amount) ? 0 : getCurrencyDecimals(code);
  return Math.abs(amount).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/** An amount written the way the store writes its prices: "$ 12.50", "PKR 1,250", "Rs 1,250 PKR". */
export function formatStoreMoney(amount: number, currency: string | null | undefined, display?: CurrencyDisplay | null): string {
  const code = String(currency ?? '').trim().toUpperCase();
  const value = Number.isFinite(Number(amount)) ? Number(amount) : 0;
  const sign = value < 0 ? '-' : '';
  const body = amountText(value, code);
  if (!code) return `${sign}${body}`;
  const symbol = SYMBOLS[code] ?? code;
  if (display === 'code') return `${sign}${code} ${body}`;
  if (display === 'symbol_code' && symbol !== code) return `${sign}${symbol} ${body} ${code}`;
  return `${sign}${symbol} ${body}`;
}

/** A store's mark for documents that print their own two-decimal numbers: "Rs {n}", "PKR {n}", "Rs {n} PKR". */
export function moneyMark(currency: string, display?: CurrencyDisplay | null): string {
  const code = String(currency ?? '').toUpperCase();
  // the invoice PDF's built-in font can only draw these two symbols; every other currency prints its code
  const symbol = code === 'PKR' ? 'Rs' : code === 'USD' ? '$' : code;
  if (display === 'code') return `${code} {n}`;
  if (display === 'symbol_code' && symbol !== code) return `${symbol} {n} ${code}`;
  return `${symbol} {n}`;
}

/** Customer e-mail tags that carry money. */
const MONEY_TAGS = ['total', 'subtotal', 'shipping', 'tax', 'refundAmount', 'newTotal', 'amountDue', 'amount', 'paymentAmount', 'quoteTotal', 'invoiceTotal', 'giftCardValue', 'balance', 'change'];
const NUMBER = String.raw`-?\d+(?:,\d{3})*(?:\.\d+)?`;
// "1250.00 PKR" or "PKR 1,250"
const MONEY = new RegExp(String.raw`(?<![\w.,])(?:(${NUMBER}) ([A-Z]{3})\b|\b([A-Z]{3}) (${NUMBER})(?![\w]))`, 'g');
// an order's item lines: only the amount that follows the dash is money (a product name may hold "5 ALL")
const ITEM_AMOUNT = new RegExp(String.raw`— (${NUMBER}) ([A-Z]{3})\b`, 'g');

const rewrite = (whole: string, amount: string, code: string, display?: CurrencyDisplay | null) =>
  isRealCurrencyCode(code) ? formatStoreMoney(Number(amount.replace(/,/g, '')), code, display) : whole;

/**
 * Callers hand the e-mail engine amounts as "<number> CODE"; this one place rewrites them into the store's price format,
 * so no call site can forget the setting.
 */
export function applyStoreMoneyFormat<T extends Record<string, any>>(vars: T, display?: CurrencyDisplay | null): T {
  const out: Record<string, any> = { ...vars };
  for (const tag of MONEY_TAGS) {
    if (typeof out[tag] !== 'string') continue;
    out[tag] = out[tag].replace(MONEY, (whole: string, a?: string, c1?: string, c2?: string, b?: string) => rewrite(whole, (a ?? b)!, (c1 ?? c2)!, display));
  }
  if (typeof out.itemList === 'string') {
    out.itemList = out.itemList.replace(ITEM_AMOUNT, (whole: string, a: string, c: string) => (isRealCurrencyCode(c) ? `— ${rewrite(whole, a, c, display)}` : whole));
  }
  return out as T;
}
