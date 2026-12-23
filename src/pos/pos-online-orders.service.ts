/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Types } from 'mongoose';
import { DatabaseService } from '@/database/databaseservice';
import { OrdersService } from '@/orders/orders.service';
import { PosService } from './pos.service';
import { PosAuthorizer } from './pos-authorizer.service';
import { AVAILABLE_STOCK_EXPR } from '../common/stock-availability.util';
import { resolveOrderLocationId, restoreLocationStock } from '../common/location-stock.util';
import { reserveRefundCapacity } from '../common/refund-cap.util';
import { computeTotals, fromMinor, toMinor } from './pos-money.util';

/** Largest-remainder split of the order's tax over its lines (by line value), so the lines add up to the order tax exactly. */
export function allocateTax(items: Array<{ lineM: number; taxM: number }>, taxM: number, subtotalM: number): void {
  if (!(subtotalM > 0) || !(taxM > 0)) { for (const i of items) i.taxM = 0; return; }
  const exact = items.map((i) => (i.lineM * taxM) / subtotalM);
  items.forEach((i, k) => { i.taxM = Math.floor(exact[k]); });
  let left = taxM - items.reduce((s, i) => s + i.taxM, 0);
  const order = exact.map((e, k) => ({ k, frac: e - Math.floor(e) })).sort((a, b) => b.frac - a.frac || a.k - b.k);
  for (let n = 0; left > 0 && n < order.length; n++, left--) items[order[n].k].taxM += 1;
}

/**
 * L3 — the till's view of the store's ONLINE orders, and the till creating them. It is a thin layer over the existing order machine
 * (`OrdersService.updateSellerOrderStatus` and friends), so the customer messages (push / e-mail / WhatsApp, per the store's own switches), the
 * finance ledger and the stock hand-off are the SAME code the storefront orders already use — nothing is re-implemented here except the POS stages,
 * who-did-what, idempotency and the till-side return.
 *
 * POS stages (what staff see) → the order's own status (courier = type ship: packing = preparing, "ready to ship" = ready, "shipped" = out_for_delivery,
 * and "returned" is the existing till return below, not a new status):
 *   new → pending · preparing → processing · ready → shipped (pickup: "ready for pickup" e-mail) / processing (local delivery, ship: stage only)
 *   out_for_delivery → shipped (+ a "Local delivery" tracking record) · handed_over (pickup) / delivered → delivered · cancelled → cancelled
 */
const TILL_TENDERS = ['cash_on_delivery', 'manual', 'manual_bank_transfer', 'store_credit', 'free', 'b2b_terms'];
export type PosStage = 'new' | 'preparing' | 'ready' | 'out_for_delivery' | 'handed_over' | 'delivered' | 'cancelled';
export type PosOrderType = 'pickup' | 'local_delivery' | 'ship';

const FLOW: Record<PosOrderType, PosStage[]> = {
  pickup: ['new', 'preparing', 'ready', 'handed_over'],
  local_delivery: ['new', 'preparing', 'ready', 'out_for_delivery', 'delivered'],
  // courier: new → packing (preparing) → ready to ship → shipped (out_for_delivery, courier + tracking) → delivered
  ship: ['new', 'preparing', 'ready', 'out_for_delivery', 'delivered'],
};

const err = (status: number, code: string, message: string, extra: object = {}) => {
  const body = { statusCode: status, code, message, ...extra };
  return status === 409 ? new ConflictException(body) : status === 403 ? new ForbiddenException(body) : status === 404 ? new NotFoundException(body) : new BadRequestException(body);
};

type Who = { employeeId: string | null; role: 'owner' | 'manager' | 'cashier' };

@Injectable()
export class PosOnlineOrdersService {
  constructor(
    private readonly db: DatabaseService,
    private readonly orders: OrdersService,
    private readonly pos: PosService,
    @Optional() private readonly authorizer?: PosAuthorizer,
  ) {}

  private get r(): any { return this.db.repositories; }

  // ── who is asking ──────────────────────────────────────────────────────────────────────────────────────
  /** A PIN-signed employee (cashier+) or the owner. `needManager`: a manager (own session, or an approver's token), else 403 with the code the till shows. */
  private async who(req: any, storeId: string, t: { employee?: string; approver?: string }, needManager = false): Promise<Who> {
    if (req?.user?.posDevice && req.user.posDevice.storeId !== storeId) throw err(403, 'POS_WRONG_STORE', 'This device belongs to another store');
    const a = await (this.authorizer as any).roleOf(req, storeId, t.employee);
    if (!a.role) throw err(403, 'POS_PIN_REQUIRED', 'A valid PIN session is required for this');
    if (!needManager || a.role === 'manager' || a.role === 'owner') return { employeeId: a.employeeId, role: a.role };
    const ap = await this.pos.verifyEmployeeToken(t.approver, storeId);
    if (!ap || ap.role !== 'manager') throw err(403, 'POS_APPROVAL_REQUIRED', 'A manager must approve this', { approver: 'manager' });
    return { employeeId: a.employeeId, role: 'cashier', ...({ approvedBy: ap.employeeId } as object) } as Who;
  }

  private async ownedStore(req: any, storeId: string): Promise<any> {
    const store: any = await this.r.storeModel.findOne({ _id: storeId, sellerId: req.user.userId, isDelete: false }).select('_id sellerId name baseCurrency').lean();
    if (!store) throw err(403, 'STORE_NOT_FOUND', 'Store not found or unauthorized');
    return store;
  }

  // ── shape ──────────────────────────────────────────────────────────────────────────────────────────────
  static typeOf(o: any): PosOrderType {
    if (o?.localDelivery) return 'local_delivery';
    return o?.fulfillmentMethod === 'pickup' ? 'pickup' : 'ship';
  }

  /** Courier / tracking details once an order is shipped: who, when, which courier and number (null before that). */
  static shippingOf(o: any, so: any) {
    const sh = (so?.shipments ?? []).length ? so.shipments[so.shipments.length - 1] : null;
    const t = sh?.tracking ?? so?.tracking ?? null;
    const entry = [...(o?.posFulfillment?.log ?? [])].reverse().find((l: any) => l.stage === 'out_for_delivery');
    const shippedAt = sh?.shippedAt ?? entry?.at ?? (t ? so?.shippedAt ?? null : null);
    if (!t && !entry && !shippedAt) return null;
    return { carrier: t?.carrier ?? null, trackingNumber: t?.trackingNumber ?? null, trackingUrl: t?.trackingUrl ?? null, shippedAt: shippedAt ?? null, shippedBy: entry?.employeeName ?? null, shippedById: entry?.employeeId ?? null };
  }

  static stageOf(o: any, so: any): PosStage {
    const type = PosOnlineOrdersService.typeOf(o);
    const kept = o?.posFulfillment?.stage as PosStage | undefined;
    const st = String(so?.status ?? 'pending');
    if (st === 'cancelled' || st === 'refunded') return 'cancelled';
    if (st === 'delivered' || st === 'completed') return type === 'pickup' ? 'handed_over' : 'delivered';
    if (st === 'shipped') return type === 'pickup' ? 'ready' : 'out_for_delivery';
    if (st === 'processing') return kept === 'ready' && type !== 'pickup' ? 'ready' : 'preparing';
    return 'new';
  }

  private row(o: any, storeId: string) {
    const si = (o.sellerOrders ?? []).findIndex((s: any) => s.storeId === storeId);
    const so = o.sellerOrders[si];
    const type = PosOnlineOrdersService.typeOf(o);
    const a = o.shippingAddress ?? {};
    return {
      id: String(o._id),
      orderNumber: o.orderNumber,
      qr: `SVXO:${o.orderNumber}`,
      type,
      stage: PosOnlineOrdersService.stageOf(o, so),
      channel: o.channel ?? 'online',
      customerName: a.recipientName ?? null,
      customerPhone: a.phoneNumber ?? null,
      address: type === 'pickup' ? null : [a.addressLine1, a.addressLine2, a.city].filter(Boolean).join(', ') || null,
      pickupLocation: o.pickupLocation ?? null,
      locationId: o.posFulfillment?.locationId ?? null,
      currency: o.currency,
      subtotal: so?.subtotal ?? o.subtotal, shippingFee: o.shippingFee ?? 0, tax: so?.taxAmount ?? o.taxAmount ?? 0, total: o.totalAmount,
      isPaid: !!o.isPaid, paymentType: o.paymentType, paymentStatus: o.paymentStatus ?? null,
      items: (so?.items ?? []).map((i: any) => ({
        itemId: String(i._id), productId: i.productId, variantId: i.variantId ?? null, name: i.name, sku: i.sku ?? null, options: i.options ?? null,
        qty: i.quantity, price: i.price, total: i.totalPrice, returnedQty: i.posReturnedQty || 0, type: i.type,
      })),
      notes: o.posFulfillment?.notes ?? o.notes ?? null,
      createdBy: o.posFulfillment?.createdBy ?? null,
      log: (o.posFulfillment?.log ?? []).map((l: any) => ({ stage: l.stage, at: l.at, employeeId: l.employeeId ?? null, employeeName: l.employeeName ?? null })),
      shipping: PosOnlineOrdersService.shippingOf(o, so),
      cancelRefund: o.posFulfillment?.cancelRefund ?? null,
      createdAt: o.createdAt, updatedAt: o.updatedAt,
    };
  }

  // ── reads ──────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * The store's orders that are the till's business: pickup, local delivery, anything created at a till, and (with `type=ship`) ship-from-store.
   * Delta by `since` (updatedAt) with a keyset cursor, so the till's offline copy only asks for what changed.
   */
  async list(req: any, storeId: string, q: { stage?: string; type?: string; scope?: string; since?: string; cursor?: string; limit?: string; q?: string }, t: { employee?: string }) {
    await this.ownedStore(req, storeId);
    await this.who(req, storeId, t);
    const limit = Math.min(Math.max(parseInt(q.limit as any) || 50, 1), 200);
    const filter: any = { isDelete: false, 'sellerOrders.storeId': storeId };
    const or: any[] = [{ fulfillmentMethod: 'pickup' }, { localDelivery: true }, { channel: 'pos' }, { posFulfillment: { $ne: null } }];
    // scope=all (the till's "All" filter): EVERY storefront order of the store, courier included. Without it the old selection stays (older apps).
    const everything = q.scope === 'all';
    if (q.type === 'ship') or.push({ fulfillmentMethod: 'ship' });
    if (!everything) filter.$or = or;
    if (q.type && q.type !== 'all' && (q.type !== 'ship' || everything)) {
      filter.$and = [q.type === 'local_delivery' ? { localDelivery: true } : q.type === 'pickup' ? { fulfillmentMethod: 'pickup', localDelivery: { $ne: true } } : { fulfillmentMethod: { $nin: ['pickup'] }, localDelivery: { $ne: true } }];
    }
    if (q.q?.trim()) filter.orderNumber = { $regex: q.q.trim().replace(/^SVXO:/i, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    const since = q.since ? new Date(q.since) : null;
    let cursorAt: Date | null = null; let cursorId: string | null = null;
    if (q.cursor) {
      const [a, b] = String(q.cursor).split('|');
      cursorAt = new Date(a); cursorId = b;
      if (isNaN(cursorAt.getTime()) || !/^[a-f0-9]{24}$/i.test(b ?? '')) throw err(400, 'CURSOR_INVALID', 'Bad cursor');
    }
    if (since && !isNaN(since.getTime())) filter.updatedAt = { $gt: since };
    if (cursorAt) filter.$and = [...(filter.$and ?? []), { $or: [{ updatedAt: { $gt: cursorAt } }, { updatedAt: cursorAt, _id: { $gt: new Types.ObjectId(cursorId!) } }] }];
    const docs: any[] = await this.r.orderModel.find(filter).sort({ updatedAt: 1, _id: 1 }).limit(limit + 1).lean();
    const page = docs.slice(0, limit);
    let rows = page.map((o) => this.row(o, storeId));
    if (q.stage) rows = rows.filter((x) => x.stage === q.stage);
    const last = page[page.length - 1];
    return {
      success: true,
      data: {
        items: rows, hasMore: docs.length > limit,
        nextCursor: last ? `${new Date(last.updatedAt).toISOString()}|${last._id}` : q.cursor ?? null,
        newCount: await this.r.orderModel.countDocuments({ isDelete: false, 'sellerOrders': { $elemMatch: { storeId, status: 'pending' } }, ...(everything ? {} : { $or: or }) }),
        serverTime: new Date().toISOString(),
      },
    };
  }

  /** By order number or by the QR payload (`SVXO:<orderNumber>`). */
  async lookup(req: any, storeId: string, ref: string, t: { employee?: string }) {
    await this.ownedStore(req, storeId);
    await this.who(req, storeId, t);
    const n = String(ref ?? '').trim().replace(/^SVXO:/i, '');
    if (!n) throw err(400, 'REF_REQUIRED', 'Scan the order QR or type the order number');
    const o: any = await this.r.orderModel.findOne({ isDelete: false, 'sellerOrders.storeId': storeId, orderNumber: { $regex: `^${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } }).lean();
    if (!o) throw err(404, 'ORDER_NOT_FOUND', 'No online order of this store has that number');
    return { success: true, data: this.row(o, storeId) };
  }

  async get(req: any, storeId: string, orderId: string, t: { employee?: string }) {
    await this.ownedStore(req, storeId);
    await this.who(req, storeId, t);
    const o = await this.load(storeId, orderId);
    return { success: true, data: this.row(o, storeId) };
  }

  private async load(storeId: string, orderId: string): Promise<any> {
    if (!Types.ObjectId.isValid(orderId)) throw err(404, 'ORDER_NOT_FOUND', 'Order not found');
    const o: any = await this.r.orderModel.findOne({ _id: orderId, isDelete: false, 'sellerOrders.storeId': storeId }).lean();
    if (!o) throw err(404, 'ORDER_NOT_FOUND', 'Order not found');
    return o;
  }

  // ── status ─────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Moves an order to a POS stage. Idempotent: the same `requestId` is a no-op, and asking for the stage the order is already in succeeds with
   * `unchanged`. Forward only along the order's own flow (pickup / local delivery / ship); skipping a step is allowed (a customer is at the counter).
   * The underlying call is the storefront's own status update, so stock, finance and the customer messages behave exactly as for web orders.
   */
  async setStage(req: any, storeId: string, orderId: string, body: { stage?: PosStage; requestId?: string; reason?: string; sessionId?: string; tracking?: any; locationId?: string; collect?: { method?: string } }, t: { employee?: string; approver?: string }) {
    const store = await this.ownedStore(req, storeId);
    const stage = body.stage as PosStage;
    if (!['preparing', 'ready', 'out_for_delivery', 'handed_over', 'delivered', 'cancelled'].includes(stage)) throw err(400, 'STAGE_INVALID', 'Unknown stage');
    const who = await this.who(req, storeId, t, stage === 'cancelled');
    const requestId = String(body.requestId ?? '').slice(0, 80);
    if (!requestId) throw err(400, 'REQUEST_ID_REQUIRED', 'requestId is required so a retry is not applied twice');
    let o = await this.load(storeId, orderId);
    if ((o.posFulfillment?.log ?? []).some((l: any) => l.requestId === requestId)) return { success: true, data: { ...this.row(o, storeId), unchanged: true } };
    let refund: { mode: string; amount: number; note: string } | null = null;

    const si = o.sellerOrders.findIndex((s: any) => s.storeId === storeId);
    const so = o.sellerOrders[si];
    const type = PosOnlineOrdersService.typeOf(o);
    const current = PosOnlineOrdersService.stageOf(o, so);
    if (current === stage) return { success: true, data: { ...this.row(o, storeId), unchanged: true } };
    if (current === 'cancelled') throw err(409, 'ORDER_CANCELLED', 'This order was cancelled');
    const label = (s: string) => s.replace(/_/g, ' ');
    // A storefront order has no till record yet: create it, and pin the location its stock leaves from (the till's, else the store's default) so the
    // reservation / drain is explicit like a pickup order's — never guessed from "the location with the most stock".
    if (!o.posFulfillment) {
      await this.r.orderModel.updateOne({ _id: orderId, $or: [{ posFulfillment: null }, { posFulfillment: { $exists: false } }] }, { $set: { posFulfillment: { stage: current, locationId: null, log: [] } } });
      o = await this.load(storeId, orderId);
    }
    if (stage !== 'cancelled' && !(await resolveOrderLocationId(this.r, o))) {
      const want = body.locationId ?? null;
      let loc: any = want ? await this.r.storeLocationModel.findOne({ _id: want, storeId, isDelete: false }).select('_id').lean() : null;
      if (want && !loc) throw err(400, 'LOCATION_INVALID', 'Unknown location');
      loc = loc ?? await this.r.storeLocationModel.findOne({ storeId, isDelete: false, isDefault: true }).select('_id').lean() ?? await this.r.storeLocationModel.findOne({ storeId, isDelete: false }).sort({ createdAt: 1 }).select('_id').lean();
      if (loc) { await this.r.orderModel.updateOne({ _id: orderId }, { $set: { 'posFulfillment.locationId': String(loc._id) } }); o = await this.load(storeId, orderId); }
    }
    const clean = (v: any, n: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
    const given = body.tracking && typeof body.tracking === 'object' ? { carrier: clean(body.tracking.carrier, 60), trackingNumber: clean(body.tracking.trackingNumber, 80), trackingUrl: clean(body.tracking.trackingUrl, 300) } : null;
    const tracking = given && (given.carrier || given.trackingNumber) ? { carrier: given.carrier ?? 'Courier', trackingNumber: given.trackingNumber ?? o.orderNumber, trackingUrl: given.trackingUrl } : null;

    if (stage === 'cancelled') {
      if (['handed_over', 'delivered'].includes(current)) throw err(409, 'ORDER_FINISHED', 'A finished order cannot be cancelled — return it instead');
      const reason = String(body.reason ?? '').trim();
      if (!reason) throw err(400, 'REASON_REQUIRED', 'Say why the order is cancelled');
      // Money: gateway-paid → the storefront's own refund (card / wallet / the seller's gateway), never cash from the drawer; paid in CASH at the till →
      // a cash-out of the refund from the open shift (so an open shift is needed, checked BEFORE anything changes); other till tenders (card/other) are
      // refunded by hand the same way; unpaid (cash on delivery / pay at pickup) → a plain cancel, no money moves. Stock reservation is released by the cancel.
      const gateway = !!o.isPaid && !TILL_TENDERS.includes(o.paymentType);
      const payMethod = o.posFulfillment?.payment?.method ?? null;
      let session: any = null;
      if (o.isPaid && !gateway && payMethod === 'cash') {
        session = body.sessionId
          ? await this.r.registerSessionModel.findOne({ _id: body.sessionId, storeId, status: 'open' }).select('_id').lean()
          : await this.r.registerSessionModel.findOne({ storeId, status: 'open' }).sort({ createdAt: -1 }).select('_id').lean();
        if (!session) throw err(409, 'NO_OPEN_SHIFT', 'This order was paid in cash at the till — open a shift to refund it from the drawer');
      }
      const before = Number(so.refundedTotal ?? 0);
      await this.orders.cancelOrderAsSeller(store.sellerId, storeId, orderId, { reason });
      if (!o.isPaid) {
        refund = { mode: 'none', amount: 0, note: 'The order was not paid, so no money moves. The reserved stock is released.' };
      } else {
        const after: any = await this.load(storeId, orderId);
        const amount = Math.max(0, Math.round((Number(after.sellerOrders[si]?.refundedTotal ?? 0) - before) * 100) / 100);
        if (gateway) {
          refund = { mode: 'gateway', amount, note: "Paid online — the refund goes back to the customer's original payment (no cash leaves the drawer)." };
        } else if (session) {
          const money = await this.pos.orderPricingContext(storeId);
          await this.r.registerSessionModel.updateOne({ _id: String(session._id) }, { $push: { cashAdjustments: { type: 'cash_out', amount, amountMinor: toMinor(amount, money.exp), reason: `Cancelled online order ${o.orderNumber}`, employeeId: who.employeeId, createdAt: new Date() } } });
          refund = { mode: 'cash', amount, note: `Refund of ${amount.toFixed(money.exp)} ${money.currency} paid out of the drawer.` };
        } else {
          refund = { mode: 'manual', amount, note: `Paid at the till (${payMethod ?? 'card'}) — refund the customer by the same method; nothing is taken from the drawer.` };
        }
        await this.r.orderModel.updateOne({ _id: orderId }, { $set: { 'posFulfillment.cancelRefund': { ...refund, at: new Date() } } });
      }
    } else {
      const flow = FLOW[type];
      const from = flow.indexOf(current); const to = flow.indexOf(stage);
      if (to < 0) throw err(400, 'STAGE_NOT_FOR_TYPE', `A ${label(type)} order has no "${label(stage)}" step`);
      if (to < from) throw err(409, 'STAGE_BACKWARDS', `This order is already ${label(current)}`);
      // the money must be in before the goods leave: unpaid (cash on delivery / pay at pickup) is collected at handover
      if ((stage === 'handed_over' || stage === 'delivered') && !o.isPaid) {
        if (!body.collect?.method) throw err(409, 'PAYMENT_NOT_COLLECTED', 'This order is not paid yet — collect the payment first', { totalDue: o.totalAmount });
        await this.orders.markPaid(store.sellerId, storeId, orderId, { actorId: who.employeeId ?? store.sellerId, actorRole: 'seller' });
      }
      const status = String(so.status);
      const steps: Array<{ status: string; tracking?: any }> = [];
      if (to >= flow.indexOf('preparing') && status === 'pending') steps.push({ status: 'processing' });
      if (stage === 'ready' && type === 'pickup') steps.push({ status: 'shipped' });
      if (stage === 'out_for_delivery' || ((stage === 'handed_over' || stage === 'delivered') && ['pending', 'processing'].includes(status) && type !== 'pickup')) {
        steps.push({ status: 'shipped', tracking: tracking ?? { carrier: type === 'local_delivery' ? 'Local delivery' : type === 'ship' ? 'Courier' : 'Store', trackingNumber: o.orderNumber, trackingUrl: null } });
      }
      if (stage === 'handed_over' || stage === 'delivered') {
        if (type === 'pickup' && ['pending', 'processing'].includes(status)) steps.push({ status: 'shipped' });
        steps.push({ status: 'delivered' });
      }
      let at = status;
      for (const s of steps) {
        if (at === s.status) continue;
        await this.orders.updateSellerOrderStatus(store.sellerId, { orderId, storeId, status: s.status, ...(s.tracking ? { tracking: s.tracking } : {}) });
        at = s.status;
      }
    }

    await this.r.orderModel.updateOne(
      { _id: orderId, 'posFulfillment.log.requestId': { $ne: requestId } },
      { $set: { 'posFulfillment.stage': stage }, $push: { 'posFulfillment.log': { stage, at: new Date(), employeeId: who.employeeId, employeeName: who.employeeId && Types.ObjectId.isValid(who.employeeId) ? ((await this.r.employeeModel.findOne({ _id: who.employeeId, storeId }).select('name').lean() as any)?.name ?? null) : null, role: who.role, requestId, ...(body.reason ? { reason: String(body.reason).slice(0, 200) } : {}) } } },
    );
    await this.r.posAuditLogModel.create([{
      storeId, employeeId: who.employeeId, action: 'online_order_status', targetId: orderId, targetType: 'order',
      metadata: { orderNumber: o.orderNumber, from: current, to: stage, requestId, type, ...(who as any).approvedBy ? { approvedBy: (who as any).approvedBy } : {} },
      deviceId: req?.user?.posDevice?.deviceId ?? null,
    }]);
    o = await this.load(storeId, orderId);
    return { success: true, data: { ...this.row(o, storeId), ...(refund ? { refund } : {}) } };
  }

  // ── the till creates an order ──────────────────────────────────────────────────────────────────────────
  /**
   * Pickup or local-delivery (or ship) order made at the till — "buy in store, ship to the customer". Priced by the server (variant price, the store's tax
   * rate, rounded per line), stock RESERVED (committedStock, guarded by real availability — the same reservation a web checkout makes), released again by
   * cancelling. Paid now (cash goes into the drawer as a cash-in on the open shift; card/other are recorded) or on delivery / at pickup.
   * Idempotent on `requestId`.
   */
  async createFromTill(req: any, storeId: string, body: any, t: { employee?: string }) {
    const store = await this.ownedStore(req, storeId);
    const who = await this.who(req, storeId, t);
    const requestId = String(body?.requestId ?? '').slice(0, 80);
    if (!requestId) throw err(400, 'REQUEST_ID_REQUIRED', 'requestId is required so a retry is not applied twice');
    const again: any = await this.r.orderModel.findOne({ checkoutId: `pos-${storeId}-${requestId}` }).lean();
    if (again) return { success: true, data: { ...this.row(again, storeId), replay: true } };

    const type = body.type as PosOrderType;
    if (!['pickup', 'local_delivery', 'ship'].includes(type)) throw err(400, 'TYPE_INVALID', 'Choose pickup, local delivery or ship');
    const name = String(body.customer?.name ?? '').trim(); const phone = String(body.customer?.phone ?? '').trim();
    if (!name || !phone) throw err(400, 'CUSTOMER_REQUIRED', 'Name and phone of the customer are needed');
    const addr = body.address ?? {};
    if (type !== 'pickup' && !String(addr.line1 ?? '').trim()) throw err(400, 'ADDRESS_REQUIRED', 'A delivery address is needed');
    const lines: Array<{ variantId: string; qty: number }> = (Array.isArray(body.items) ? body.items : []).map((i: any) => ({ variantId: String(i.variantId), qty: Number(i.qty) }));
    if (!lines.length || lines.some((l) => !Types.ObjectId.isValid(l.variantId) || !Number.isInteger(l.qty) || l.qty < 1)) throw err(400, 'ITEMS_INVALID', 'Add at least one item with a whole quantity');
    const paid = body.paid ?? null; // { method: 'cash'|'card'|'other', reference? } | null (pay on delivery / at pickup)
    if (paid && !['cash', 'card', 'other'].includes(paid.method)) throw err(400, 'PAYMENT_INVALID', 'Paid now must be cash, card or other');

    const money = await this.pos.orderPricingContext(storeId);
    const exp = money.exp;
    const vdocs: any[] = await this.r.productVariantModel.find({ _id: { $in: lines.map((l) => l.variantId) }, storeId, isDelete: false }).lean();
    const pdocs: any[] = await this.r.productModel.find({ _id: { $in: vdocs.map((v) => v.productId) }, storeId, isDelete: false }).lean();
    const items: any[] = [];
    for (const l of lines) {
      const v = vdocs.find((x) => String(x._id) === l.variantId);
      const p = pdocs.find((x) => String(x._id) === String(v?.productId));
      if (!v || !p) throw err(400, 'ITEM_NOT_FOUND', 'An item is not sold by this store');
      if (p.type !== 'physical') throw err(400, 'ITEM_NOT_PHYSICAL', `${p.name} cannot be picked up or delivered`);
      const unit = Number(v.price) || 0;
      items.push({ v, p, qty: l.qty, unit, lineM: toMinor(unit * l.qty, exp), taxM: 0 });
    }
    // Tax: the SAME rule as a POS sale (computeTotals) and a storefront checkout (one tax figure for the store's taxable subtotal): ONE rounding for
    // the whole order, never one per line. The per-item share is only for the order record and is allocated so the items add up to the order's tax.
    const totalsM = computeTotals(items.map((i) => ({ price: i.unit, qty: i.qty })), { exp, taxRate: money.taxRate || 0 });
    const subtotalM = totalsM.minor.subtotal;
    const taxM = totalsM.minor.tax;
    allocateTax(items, taxM, subtotalM);
    const feeM = type === 'pickup' ? 0 : toMinor(Math.max(0, Number(body.deliveryFee) || 0), exp);
    const totalM = subtotalM + taxM + feeM;

    // pickup location (a store location); the stage log + stock hand-off use it
    let location: any = null;
    const locId = body.locationId ?? body.pickupLocationId ?? null;
    if (locId) {
      location = await this.r.storeLocationModel.findOne({ _id: locId, storeId, isDelete: false }).lean();
      if (!location) throw err(400, 'LOCATION_INVALID', 'Unknown location');
    } else {
      location = await this.r.storeLocationModel.findOne({ storeId, isDelete: false, isDefault: true }).lean() ?? await this.r.storeLocationModel.findOne({ storeId, isDelete: false }).sort({ createdAt: 1 }).lean();
    }

    // reserve stock (all-or-nothing)
    const reserved: Array<{ variantId: string; qty: number }> = [];
    try {
      for (const i of items) {
        if (i.v.unlimitedStock) continue;
        const res = await this.r.productVariantModel.updateOne({ _id: i.v._id, isDelete: false, $expr: { $gte: [AVAILABLE_STOCK_EXPR, i.qty] } }, { $inc: { committedStock: i.qty } });
        if (res.modifiedCount === 0) throw err(409, 'INSUFFICIENT_STOCK', `Not enough stock for ${i.p.name}`, { variantId: String(i.v._id) });
        reserved.push({ variantId: String(i.v._id), qty: i.qty });
      }
    } catch (e) {
      for (const x of reserved) await this.r.productVariantModel.updateOne({ _id: x.variantId }, [{ $set: { committedStock: { $max: [0, { $subtract: ['$committedStock', x.qty] }] } } }]);
      throw e;
    }

    const orderNumber = `ORD-${Date.now()}-${Math.floor(Math.random() * 9000 + 1000)}`;
    const now = new Date();
    const payMeta = paid ? { method: paid.method, amountMinor: totalM, reference: paid.reference ?? null, at: now, employeeId: who.employeeId, sessionId: body.sessionId ?? null } : null;
    let order: any;
    try {
      order = await this.r.orderModel.create({
        orderNumber,
        userId: `pos:${body.customer?.posCustomerId ?? 'walk-in'}`,
        checkoutId: `pos-${storeId}-${requestId}`,
        currency: money.currency, fxSnapshots: [], ratePerUSD: money.currency === 'USD' ? 1 : null,
        channel: 'pos',
        sellerOrders: [{
          sellerId: store.sellerId, storeId, fulfillmentType: 'physical', status: 'pending',
          subtotal: fromMinor(subtotalM, exp), taxAmount: fromMinor(taxM, exp),
          items: items.map((i) => ({
            productId: String(i.p._id), variantId: String(i.v._id), type: 'physical', productType: 'physical', name: i.p.name, image: i.p.gallery?.[0] ?? null,
            sku: i.v.sku ?? null, options: i.v.options ?? [], quantity: i.qty, price: i.unit, totalPrice: fromMinor(i.lineM, exp), taxUSD: fromMinor(i.taxM, exp), status: 'pending',
          })),
        }],
        shippingAddress: {
          recipientName: name, phoneNumber: phone, addressLine1: type === 'pickup' ? 'Store pickup' : String(addr.line1).trim(), addressLine2: addr.line2 ?? null,
          city: String(addr.city ?? (location?.name ?? '—')), state: String(addr.state ?? '—'), zipCode: String(addr.zipCode ?? '—'), country: addr.country ?? null,
        },
        fulfillmentMethod: type === 'pickup' ? 'pickup' : 'ship', localDelivery: type === 'local_delivery',
        pickupLocation: type === 'pickup' ? { name: location?.name ?? store.name ?? null, address: location?.address ?? null, instructions: body.instructions ?? null } : null,
        subtotal: fromMinor(subtotalM, exp), shippingFee: fromMinor(feeM, exp), taxAmount: fromMinor(taxM, exp), totalAmount: fromMinor(totalM, exp),
        paymentType: paid ? 'manual' : 'cash_on_delivery', paymentMethodName: paid ? `Paid at the till (${paid.method})` : type === 'pickup' ? 'Pay at pickup' : 'Cash on delivery',
        paymentStatus: paid ? 'paid' : 'unpaid', isPaid: !!paid, paidAt: paid ? now : null,
        orderStatus: 'pending',
        posFulfillment: { stage: 'new', locationId: location ? String(location._id) : null, requestId, createdBy: who.employeeId, notes: body.notes ?? null, payment: payMeta, deliveryFeeMinor: feeM, log: [{ stage: 'new', at: now, employeeId: who.employeeId, role: who.role, requestId }] },
      });
    } catch (e) {
      for (const x of reserved) await this.r.productVariantModel.updateOne({ _id: x.variantId }, [{ $set: { committedStock: { $max: [0, { $subtract: ['$committedStock', x.qty] }] } } }]);
      throw e;
    }

    // paid now in cash → the money is in the drawer of the open shift
    if (paid?.method === 'cash' && body.sessionId) {
      const session: any = await this.r.registerSessionModel.findOne({ _id: body.sessionId, storeId, status: 'open' }).select('_id').lean();
      if (session) {
        await this.r.registerSessionModel.updateOne({ _id: body.sessionId }, { $push: { cashAdjustments: { type: 'cash_in', amount: fromMinor(totalM, exp), amountMinor: totalM, reason: `Online order ${orderNumber} paid at the till`, employeeId: who.employeeId, createdAt: now } } });
      }
    }
    await this.r.posAuditLogModel.create([{ storeId, employeeId: who.employeeId, action: 'online_order_created', targetId: String(order._id), targetType: 'order', metadata: { orderNumber, type, totalMinor: totalM, paid: !!paid, requestId }, deviceId: req?.user?.posDevice?.deviceId ?? null }]);
    return { success: true, data: this.row(order.toObject ? order.toObject() : order, storeId) };
  }

  // ── cross-channel return ───────────────────────────────────────────────────────────────────────────────
  /**
   * An online order returned at the till. Stock goes back to the TILL's location (`locationId`, else the order's), the refund follows the original
   * tender: an online-gateway order is refunded through the gateway (needs the server — the till says so when it cannot reach it), cash / pay-at-pickup /
   * till-paid-cash orders are refunded in cash from the open shift (or to store credit), per what the store allows. Idempotent on `requestId`.
   */
  async returnAtTill(req: any, storeId: string, orderId: string, body: { requestId?: string; items?: Array<{ itemId: string; qty: number }>; reasonCode?: string; restock?: boolean; refundTo?: 'original' | 'cash' | 'store_credit'; locationId?: string; sessionId?: string; reason?: string }, t: { employee?: string; approver?: string }) {
    const store = await this.ownedStore(req, storeId);
    const who = await this.who(req, storeId, t, true);
    const requestId = String(body.requestId ?? '').slice(0, 80);
    if (!requestId) throw err(400, 'REQUEST_ID_REQUIRED', 'requestId is required so a retry is not applied twice');
    const o = await this.load(storeId, orderId);
    if ((o.posFulfillment?.returns ?? []).some((x: any) => x.requestId === requestId)) return { success: true, data: { ...this.row(o, storeId), replay: true } };

    const si = o.sellerOrders.findIndex((s: any) => s.storeId === storeId);
    const so = o.sellerOrders[si];
    const stage = PosOnlineOrdersService.stageOf(o, so);
    if (!['handed_over', 'delivered'].includes(stage)) throw err(409, 'ORDER_NOT_HANDED_OVER', 'Only an order that was handed over or delivered can be returned');
    if (!o.isPaid) throw err(409, 'ORDER_NOT_PAID', 'This order was never paid — cancel it instead');

    const money = await this.pos.orderPricingContext(storeId);
    const exp = money.exp;
    const wanted = (body.items ?? []).filter((i) => Number(i.qty) > 0);
    if (!wanted.length) throw err(400, 'ITEMS_REQUIRED', 'Choose the items being returned');
    const plan: Array<{ idx: number; item: any; qty: number; amountM: number }> = [];
    for (const w of wanted) {
      const idx = so.items.findIndex((i: any) => String(i._id) === String(w.itemId));
      if (idx < 0) throw err(400, 'RETURN_BAD_ITEM', 'An item is not on this order');
      const it = so.items[idx];
      const left = it.quantity - (it.posReturnedQty || 0);
      if (!Number.isInteger(w.qty) || w.qty > left) throw err(409, 'RETURN_EXCEEDS', `Only ${left} of "${it.name}" can still be returned`, { itemId: String(it._id), left });
      const lineM = toMinor((it.totalPrice || 0) + (it.taxUSD || 0), exp);
      const doneM = ((o.posFulfillment?.returns ?? []) as any[]).flatMap((x) => x.items ?? []).filter((x: any) => String(x.itemId) === String(it._id)).reduce((sum: number, x: any) => sum + (x.amountMinor || 0), 0);
      const amountM = w.qty === left ? Math.max(0, lineM - doneM) : Math.round((lineM * w.qty) / it.quantity);
      plan.push({ idx, item: it, qty: w.qty, amountM });
    }
    const totalM = plan.reduce((s, p) => s + p.amountM, 0);
    const amount = fromMinor(totalM, exp);

    // how the money goes back
    const gateway = !['cash_on_delivery', 'manual', 'manual_bank_transfer', 'store_credit', 'free', 'b2b_terms'].includes(o.paymentType);
    const refundTo = body.refundTo ?? (gateway ? 'original' : 'cash');
    if (gateway && refundTo === 'cash') throw err(409, 'GATEWAY_REFUND_ONLINE_ONLY', 'This order was paid online — it can only be refunded to the original payment or to store credit, and that needs an internet connection');
    if (!gateway && refundTo === 'original') throw err(400, 'REFUND_TARGET_INVALID', 'This order was paid in cash or at the till — refund it in cash or to store credit');
    if (refundTo === 'cash') {
      const session: any = body.sessionId ? await this.r.registerSessionModel.findOne({ _id: body.sessionId, storeId, status: 'open' }).select('_id').lean() : null;
      if (!session) throw err(409, 'NO_OPEN_SHIFT', 'Open a shift to pay a cash refund from the drawer');
    }

    // claim the quantities first (atomic), then move money and stock — a retry with the same requestId is a no-op
    const claimFilter: any = { _id: orderId, 'posFulfillment.returns.requestId': { $ne: requestId } };
    const claimSet: any = {};
    plan.forEach((p) => { claimFilter[`sellerOrders.${si}.items.${p.idx}.posReturnedQty`] = p.item.posReturnedQty || 0; });
    plan.forEach((p) => { claimSet[`sellerOrders.${si}.items.${p.idx}.posReturnedQty`] = (p.item.posReturnedQty || 0) + p.qty; });
    const claimed = await this.r.orderModel.updateOne(claimFilter, {
      $set: claimSet,
      $push: { 'posFulfillment.returns': { requestId, at: new Date(), employeeId: who.employeeId, amountMinor: totalM, refundTo, items: plan.map((p) => ({ itemId: String(p.item._id), qty: p.qty, amountMinor: p.amountM })) } },
    });
    if (claimed.modifiedCount === 0) throw err(409, 'RETURN_CONFLICT', 'This order was just changed — refresh and try again');
    const unclaim = async () => this.r.orderModel.updateOne({ _id: orderId }, { $set: Object.fromEntries(plan.map((p) => [`sellerOrders.${si}.items.${p.idx}.posReturnedQty`, p.item.posReturnedQty || 0])), $pull: { 'posFulfillment.returns': { requestId } } });

    let refundNote = '';
    try {
      if (refundTo === 'cash') {
        await reserveRefundCapacity(this.r.orderModel, orderId, si, amount);
        await this.r.registerSessionModel.updateOne({ _id: body.sessionId }, { $push: { cashAdjustments: { type: 'cash_out', amount, amountMinor: totalM, reason: `Return of online order ${o.orderNumber}`, employeeId: who.employeeId, createdAt: new Date() } } });
        refundNote = `${amount.toFixed(exp)} ${money.currency} refunded in cash`;
      } else {
        await this.orders.refundOrderAsSeller(store.sellerId, storeId, orderId, { amount, reason: body.reason || `Returned at the till (${body.reasonCode ?? 'return'})`, refundTo: refundTo === 'store_credit' ? 'store_credit' : 'original' });
        refundNote = refundTo === 'store_credit' ? `${amount.toFixed(exp)} ${money.currency} to store credit` : `${amount.toFixed(exp)} ${money.currency} refunded to the original payment`;
      }
    } catch (e: any) {
      await unclaim();
      if (gateway) throw err(409, 'GATEWAY_REFUND_FAILED', `The online refund could not be made: ${e?.message ?? 'the payment provider refused it'}. Nothing was changed.`);
      throw e;
    }

    // stock back to the till's location
    const restock = body.restock !== false;
    const locationId = body.locationId ?? o.posFulfillment?.locationId ?? null;
    if (restock) {
      for (const p of plan) {
        if (!p.item.variantId || p.item.type !== 'physical') continue;
        const v: any = await this.r.productVariantModel.findOne({ _id: p.item.variantId, isDelete: false }).select('unlimitedStock stock productId').lean();
        if (!v || v.unlimitedStock) continue;
        await this.r.productVariantModel.updateOne({ _id: p.item.variantId }, { $inc: { stock: p.qty } });
        await restoreLocationStock(this.r, String(p.item.variantId), p.qty, { preferLocationId: locationId });
        await this.r.stockAdjustmentModel?.create({ storeId, productId: p.item.productId, variantId: p.item.variantId, locationId, productName: p.item.name, sku: p.item.sku ?? null, previousStock: v.stock, newStock: v.stock + p.qty, delta: p.qty, reason: 'return', note: `Online order ${o.orderNumber} returned at the till`, adjustedBy: who.employeeId ?? store.sellerId, adjustedByName: null });
      }
    }
    await this.r.posAuditLogModel.create([{ storeId, employeeId: who.employeeId, action: 'online_order_return', targetId: orderId, targetType: 'order', metadata: { orderNumber: o.orderNumber, requestId, amountMinor: totalM, refundTo, restock, locationId, items: plan.map((p) => ({ itemId: String(p.item._id), qty: p.qty })), ...(who as any).approvedBy ? { approvedBy: (who as any).approvedBy } : {} }, deviceId: req?.user?.posDevice?.deviceId ?? null }]);
    const fresh = await this.load(storeId, orderId);
    return { success: true, message: refundNote, data: { ...this.row(fresh, storeId), refundedMinor: totalM, refundTo, restocked: restock } };
  }
}
