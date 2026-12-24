/* eslint-disable prettier/prettier */
/**
 * L5 — the server's copy of the till's PromotionEngine (pos/lib/app/data/promotions/promotion_engine.dart): same rules, same rounding, so the
 * till's locally applied promotions can be re-checked when the sale syncs. `test/fixtures/promotions_cases.json` (in both repos) is replayed against both.
 * Integer minor units. A promotion is the shape `PosPromotionsService.shape` returns.
 */
export interface PromoLine { id: string; productId: string; categoryId?: string | null; unitMinor: number; qty: number }
export interface PromoApplied { promotionId: string; name: string; amountMinor: number; perLine: Record<string, number> }
export interface PromoResult { applied: PromoApplied[]; blocksCoupon: boolean; totalMinor: number }

const mins = (t: any): number | null => { const m = /^(\d{2}):(\d{2})$/.exec(String(t ?? '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const half = (n: number) => Math.round(n + Number.EPSILON); // half-up for positives (Dart: .round())

function inWindow(p: any, now: Date, tzParts: { dow: number; minutes: number }): boolean {
  const from = mins(p.fromTime), to = mins(p.toTime);
  const { dow, minutes: cur } = tzParts;
  const days: number[] = p.days ?? [];
  const dayOk = (d: number) => days.length === 0 || days.includes(d);
  if (from == null || to == null) return dayOk(dow);
  if (from <= to) return dayOk(dow) && cur >= from && cur < to;
  if (cur >= from) return dayOk(dow);
  return cur < to && dayOk((dow + 6) % 7);
}

function spread(t: PromoLine[], amount: number): Record<string, number> {
  const total = t.reduce((s, l) => s + l.unitMinor * l.qty, 0);
  if (total <= 0 || amount <= 0) return {};
  const exact = t.map((l) => (amount * l.unitMinor * l.qty) / total);
  const floors = exact.map((e) => Math.floor(e));
  let left = amount - floors.reduce((s, v) => s + v, 0);
  const order = t.map((_, i) => i).sort((a, b) => (exact[b] - floors[b]) - (exact[a] - floors[a]));
  for (let n = 0; left > 0 && n < order.length; n++, left--) floors[order[n]]++;
  const out: Record<string, number> = {};
  t.forEach((l, i) => { if (floors[i] > 0) out[l.id] = floors[i]; });
  return out;
}

function units(t: PromoLine[]) {
  const u: { id: string; price: number }[] = [];
  for (const l of t) for (let i = 0; i < l.qty; i++) u.push({ id: l.id, price: l.unitMinor });
  return u.sort((a, b) => b.price - a.price);
}

function compute(p: any, t: PromoLine[], exp: number): Record<string, number> {
  const sub = t.reduce((s, l) => s + l.unitMinor * l.qty, 0);
  switch (p.kind) {
    case 'bogo': {
      const buy = p.buyQuantity ?? 0, get = p.getQuantity ?? 0;
      if (buy < 1 || get < 1) return {};
      const u = units(t), group = buy + get, out: Record<string, number> = {};
      for (let g = 0; (g + 1) * group <= u.length; g++) for (let k = 0; k < get; k++) { const x = u[g * group + buy + k]; out[x.id] = (out[x.id] ?? 0) + half((x.price * (p.getDiscountPercent ?? 100)) / 100); }
      return out;
    }
    case 'quantity_tier': {
      const qty = t.reduce((s, l) => s + l.qty, 0);
      let pct = 0;
      for (const tier of p.tiers ?? []) if (qty >= tier.minQty && tier.percent > pct) pct = tier.percent;
      return pct > 0 ? spread(t, half((sub * pct) / 100)) : {};
    }
    case 'bundle_price': {
      const n = p.bundleQty ?? 0, price = Math.round((p.bundlePrice ?? 0) * 10 ** exp);
      if (n < 2 || price <= 0) return {};
      const u = units(t), out: Record<string, number> = {};
      for (let g = 0; (g + 1) * n <= u.length; g++) {
        const chunk = u.slice(g * n, (g + 1) * n), total = chunk.reduce((s, x) => s + x.price, 0), saved = total - price;
        if (saved <= 0) continue;
        let left = saved;
        chunk.forEach((x, i) => { const share = i === chunk.length - 1 ? left : Math.floor((saved * x.price) / total); left -= share; out[x.id] = (out[x.id] ?? 0) + share; });
      }
      return out;
    }
    default: {
      const isFixed = p.kind === 'fixed' || (p.kind === 'time_window' && p.baseType === 'fixed');
      const amount = isFixed ? Math.min(sub, Math.max(0, Math.round((p.value ?? 0) * 10 ** exp))) : half((sub * (p.value ?? 0)) / 100);
      return amount > 0 ? spread(t, amount) : {};
    }
  }
}

export function applyPromotions(opts: { lines: PromoLine[]; promotions: any[]; now: Date; tz: { dow: number; minutes: number }; segmentIds?: Set<string>; exp: number }): PromoResult {
  const live = opts.lines.filter((l) => l.qty > 0 && l.unitMinor > 0);
  const none: PromoResult = { applied: [], blocksCoupon: false, totalMinor: 0 };
  if (!live.length) return none;
  const subtotal = live.reduce((s, l) => s + l.unitMinor * l.qty, 0);
  const cands: { p: any; per: Record<string, number>; amount: number }[] = [];
  for (const p of opts.promotions) {
    const starts = p.startsAt ? new Date(p.startsAt) : null, ends = p.endsAt ? new Date(p.endsAt) : null;
    if ((starts && opts.now < starts) || (ends && opts.now > ends)) continue;
    if (p.customerSegmentId && !(opts.segmentIds ?? new Set()).has(String(p.customerSegmentId))) continue;
    if (p.minOrderAmount != null && subtotal < Math.round(p.minOrderAmount * 10 ** opts.exp)) continue;
    const windowed = p.kind === 'time_window' || (p.days ?? []).length > 0 || (p.fromTime && p.toTime);
    if (windowed && !inWindow(p, opts.now, opts.tz)) continue;
    const target = live.filter((l) => p.target === 'category' ? !!l.categoryId && (p.categoryIds ?? []).includes(l.categoryId) : p.target === 'products' ? (p.productIds ?? []).includes(l.productId) : true);
    if (!target.length) continue;
    const per = compute(p, target, opts.exp);
    const amount = Object.values(per).reduce((s, v) => s + v, 0);
    if (amount > 0) cands.push({ p, per, amount });
  }
  if (!cands.length) return none;
  const room: Record<string, number> = {}; live.forEach((l) => { room[l.id] = l.unitMinor * l.qty; });
  const applied: PromoApplied[] = []; let stackTotal = 0;
  for (const c of cands.filter((x) => !x.p.exclusive).sort((a, b) => b.amount - a.amount)) {
    const capped: Record<string, number> = {};
    for (const [id, v] of Object.entries(c.per)) { const take = Math.max(0, Math.min(v, room[id] ?? 0)); if (take > 0) { capped[id] = take; room[id] -= take; } }
    const sum = Object.values(capped).reduce((s, v) => s + v, 0);
    if (sum > 0) { applied.push({ promotionId: String(c.p.id), name: c.p.name, amountMinor: sum, perLine: capped }); stackTotal += sum; }
  }
  const ex = cands.filter((x) => x.p.exclusive).sort((a, b) => b.amount - a.amount);
  if (ex.length && ex[0].amount > stackTotal) {
    const c = ex[0];
    return { applied: [{ promotionId: String(c.p.id), name: c.p.name, amountMinor: c.amount, perLine: c.per }], blocksCoupon: true, totalMinor: c.amount };
  }
  return { applied, blocksCoupon: false, totalMinor: stackTotal };
}

/** Day of week (0 = Sunday) and minutes since midnight in `tz`. */
export function tzParts(now: Date, tz: string): { dow: number; minutes: number } {
  try {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(now);
    const g = (t: string) => f.find((x) => x.type === t)?.value ?? '';
    const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(g('weekday'));
    return { dow: dow < 0 ? now.getUTCDay() : dow, minutes: (Number(g('hour')) % 24) * 60 + Number(g('minute')) };
  } catch { return { dow: now.getUTCDay(), minutes: now.getUTCHours() * 60 + now.getUTCMinutes() }; }
}

export interface BelowCostLine { variantId: string | null; sku: string | null; name: string | null; grossMinor: number; promoMinor: number; costMinor: number; belowByMinor: number }

/**
 * FIX-6: the sale lines whose automatic promotions take them BELOW THEIR COST. Only a line whose cost is known (unitCostMinor not null) can be judged;
 * a line with no promotion discount is never listed (selling under cost without a promotion is the price's business, not the promotion's).
 * `perLine` is the engine's `perLine` allocation per line id (the line's index as a string), summed over the applied promotions.
 */
export function promotionsBelowCost(
  lines: Array<{ variantId?: any; sku?: any; name?: any; unitMinor: number; qty: number; unitCostMinor: number | null | undefined }>,
  applied: Array<{ perLine: Record<string, number> }>,
): { lines: BelowCostLine[]; totalBelowByMinor: number } | null {
  const out: BelowCostLine[] = [];
  lines.forEach((l, i) => {
    if (l.unitCostMinor == null || !Number.isFinite(l.unitCostMinor)) return;
    const promo = applied.reduce((a, x) => a + (x.perLine?.[String(i)] ?? 0), 0);
    if (promo <= 0) return;
    const gross = Math.round(l.unitMinor * l.qty);
    const cost = Math.round(l.unitCostMinor * l.qty);
    const net = gross - promo;
    if (net < cost) out.push({ variantId: l.variantId != null ? String(l.variantId) : null, sku: l.sku ?? null, name: l.name ?? null, grossMinor: gross, promoMinor: promo, costMinor: cost, belowByMinor: cost - net });
  });
  return out.length ? { lines: out, totalBelowByMinor: out.reduce((a, x) => a + x.belowByMinor, 0) } : null;
}
