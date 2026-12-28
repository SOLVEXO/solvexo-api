/* eslint-disable prettier/prettier */
import { computeInsights, dailySummaryText, SoldAgg, StockVariant } from './pos-insights.service';

const sold = (id: string, qty: number, net: number, cost: number, name = id): SoldAgg => ({ variantId: id, name, qty, netMinor: net, costMinor: cost, costedNetMinor: cost > 0 ? net : 0 });
const v = (id: string, stock: number, o: Partial<StockVariant> = {}): StockVariant => ({ id, productId: 'p' + id, sku: 'sku' + id, stock, reorderPoint: null, costPriceMinor: 100, ...o });
const now = new Date('2026-12-23T00:00:00Z');

describe('L11 computeInsights', () => {
  it('best sellers sorted by quantity', () => {
    const r = computeInsights([sold('a', 5, 500, 300), sold('b', 50, 5000, 3000), sold('c', 20, 2000, 1000)], [], 30, now);
    expect(r.bestSellers.map((x) => x.variantId)).toEqual(['b', 'c', 'a']);
  });

  it('reorder: fast seller with <7 days cover, or at its reorder point; slow-cover items are left alone', () => {
    const r = computeInsights([sold('a', 60, 6000, 3000), sold('b', 3, 300, 150)], [v('a', 10), v('b', 40), v('c', 2, { reorderPoint: 5 }), v('d', 500)], 30, now);
    const ids = r.reorder.map((x) => x.variantId);
    expect(ids).toContain('a'); // 2/day, 5 days of cover
    expect(ids).toContain('c'); // at its reorder point, no sales
    expect(ids).not.toContain('b');
    expect(ids).not.toContain('d');
    const a = r.reorder.find((x) => x.variantId === 'a')!;
    expect(a.suggestedQty).toBe(Math.ceil(2 * 21 - 10));
    expect(a.estimatedCostMinor).toBe(100 * a.suggestedQty);
  });

  it('FIX-10: a well-stocked seller without a reorder point is NOT suggested (and reorderInfo says why); it appears once stock falls under 7 days of cover or to its reorder point', () => {
    const sales = [sold('a', 42, 4200, 2100)]; // 1.4 / day over 30 days
    const well = computeInsights(sales, [v('a', 58)], 30, now);
    expect(well.reorder).toEqual([]);
    expect(well.reorderInfo).toEqual({ leadDays: 7, coverDays: 14, considered: 1, withReorderPoint: 0, selling: 1 });
    expect(computeInsights(sales, [v('a', 9)], 30, now).reorder.map((x) => x.variantId)).toEqual(['a']); // 6.4 days of cover
    expect(computeInsights(sales, [v('a', 10)], 30, now).reorder).toEqual([]); // 7.1 days
    const atPoint = computeInsights(sales, [v('a', 30, { reorderPoint: 30 })], 30, now);
    expect(atPoint.reorder.map((x) => x.variantId)).toEqual(['a']); // at its reorder point even with plenty of cover
    expect(atPoint.reorderInfo.withReorderPoint).toBe(1);
  });

  it('slow movers (over 90 days of cover) and dead stock (in stock, no sales, older than the window)', () => {
    const r = computeInsights([sold('s', 1, 100, 50)], [v('s', 500), v('dead', 10, { createdAt: new Date('2026-01-01') }), v('new', 10, { createdAt: new Date('2026-12-20') }), v('empty', 0)], 30, now);
    expect(r.slowMovers.map((x) => x.variantId)).toEqual(['s']);
    expect(r.deadStock.map((x) => x.variantId)).toEqual(['dead']);
    expect(r.deadStock[0].stockCostMinor).toBe(1000);
  });

  it('margin alerts: low and below-cost, only where cost is known', () => {
    const r = computeInsights([sold('ok', 10, 1000, 500), sold('low', 10, 1000, 950), sold('neg', 10, 1000, 1200), sold('nocost', 10, 1000, 0)], [], 30, now);
    expect(r.marginAlerts.map((x) => [x.variantId, x.belowCost])).toEqual([['neg', true], ['low', false]]);
  });

  it('summary text', () => {
    const t = dailySummaryText('Shop', { salesCount: 1, netMinor: 1200, yesterdayNetMinor: 1000, top: 'Tea', lowStock: 2 }, (m) => `Rs ${m / 100}`);
    expect(t).toBe('Shop — today: 1 sale, Rs 12 (+20% vs yesterday). Best seller: Tea. 2 items to reorder.');
  });
});
