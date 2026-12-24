/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { Long } from 'mongodb';
import { DatabaseService } from '@/database/databaseservice';
import { PosAuthorizer } from './pos-authorizer.service';

const err = (status: number, code: string, message: string) => {
  const body = { statusCode: status, code, message };
  return status === 409 ? new ConflictException(body) : status === 403 ? new ForbiddenException(body) : status === 404 ? new NotFoundException(body) : new BadRequestException(body);
};
const round2 = (n: number) => Math.round(n * 100) / 100;
const MAX_CARD = 1_000_000;

export function newTillGiftCardCode(): string {
  const raw = randomBytes(5).toString('hex').toUpperCase();
  return `GC${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/**
 * L5 — gift cards at the till: balance, sell, activate a pre-printed card, top up, and redeem as a tender. Same cards and ledger as the storefront
 * (GiftCard / GiftCardTransaction), so a card sold at the till can be spent online and the other way round. Every money write is idempotent:
 * the ledger row carries `pos:<kind>:<ref>` in `checkoutId`, checked before the balance moves. Redeem is a conditional `$inc` — a card can never go negative.
 * The tender is online-only by design (the balance lives on the server); the till fast-fails when offline.
 */
@Injectable()
export class PosGiftCardsService {
  constructor(private readonly db: DatabaseService, @Optional() private readonly authorizer?: PosAuthorizer) {}
  private get r(): any { return this.db.repositories; }

  private async who(req: any, storeId: string, employee?: string) {
    if (req?.user?.posDevice && req.user.posDevice.storeId !== storeId) throw err(403, 'POS_WRONG_STORE', 'This device belongs to another store');
    const a = await (this.authorizer as any).roleOf(req, storeId, employee);
    if (!a.role) throw err(403, 'POS_PIN_REQUIRED', 'A valid PIN session is required for this');
    return a as { role: string; employeeId: string | null };
  }

  private async store(storeId: string): Promise<any> {
    const s: any = await this.r.storeModel.findOne({ _id: storeId, isDelete: false }).select('_id baseCurrency').lean();
    if (!s) throw err(404, 'STORE_NOT_FOUND', 'Store not found');
    return s;
  }

  private amount(v: any): number {
    const n = round2(Number(v));
    if (!Number.isFinite(n) || n <= 0 || n > MAX_CARD) throw err(400, 'GIFT_CARD_BAD_AMOUNT', 'Enter a valid amount');
    return n;
  }

  /**
   * Cash taken for a card sold / topped up at the till goes into the shift's drawer (Expected cash line "Gift cards sold (cash)"). Not sales revenue.
   * Only when the till names its open shift (`sessionId`) and pays in cash (the default); the ledger row remembers the shift so the daybook can list it.
   */
  private async cashIntoShift(storeId: string, body: any, value: number, txId: any): Promise<void> {
    const sessionId = String(body?.sessionId ?? '').trim();
    const method = String(body?.method ?? 'cash').toLowerCase();
    if (!sessionId || method !== 'cash') return;
    const sess: any = await this.r.registerSessionModel.findOne({ _id: sessionId, storeId, status: 'open' }).select('_id currencyExponent').lean();
    if (!sess) return;
    const exp = sess.currencyExponent ?? 2;
    const minor = Math.round(value * 10 ** exp);
    await this.r.registerSessionModel.updateOne({ _id: sessionId }, { $inc: { giftCardCash: value, giftCardCashMinor: Long.fromNumber(minor) } });
    await this.r.giftCardTransactionModel.updateOne({ _id: txId }, { $set: { sessionId, cashMinor: minor } });
  }

  private view(c: any) {
    const expired = !!c.expiresAt && new Date(c.expiresAt).getTime() <= Date.now();
    return { code: c.code, balance: c.balance, initialValue: c.initialValue, currency: c.currency, status: expired ? 'expired' : c.status, expiresAt: c.expiresAt ?? null };
  }

  private async ledgerOnce(storeId: string, type: string, key: string) {
    return this.r.giftCardTransactionModel.findOne({ storeId, type, checkoutId: key }).lean();
  }

  async balance(req: any, storeId: string, code: string, employee?: string) {
    await this.who(req, storeId, employee);
    const c: any = code ? await this.r.giftCardModel.findOne({ storeId, code: String(code).trim().toUpperCase(), isDelete: false }).lean() : null;
    if (!c) throw err(404, 'GIFT_CARD_NOT_FOUND', 'Gift card not found');
    return { success: true, data: this.view(c) };
  }

  /** Sell a new card (code generated) or activate a pre-printed one (`code` given and not yet known). */
  async sell(req: any, storeId: string, body: any, employee?: string) {
    const who = await this.who(req, storeId, employee);
    const store = await this.store(storeId);
    const value = this.amount(body?.amount);
    const ref = String(body?.ref ?? '').trim();
    const custom = body?.code ? String(body.code).trim().toUpperCase() : '';
    if (custom && !/^[A-Z0-9-]{4,32}$/.test(custom)) throw err(400, 'GIFT_CARD_BAD_CODE', 'Card code can only use letters, numbers and dashes');
    const key = ref ? `pos:sell:${ref}` : '';
    if (key) {
      const done: any = await this.ledgerOnce(storeId, 'issue', key);
      if (done) { const c: any = await this.r.giftCardModel.findById(done.giftCardId).lean(); if (c) return { success: true, data: { ...this.view(c), replayed: true } }; }
    }
    let card: any = null;
    for (let i = 0; i < 3 && !card; i++) {
      try {
        card = await this.r.giftCardModel.create({
          storeId, code: custom || newTillGiftCardCode(), currency: store.baseCurrency, initialValue: value, balance: value, issuedBy: 'manual',
          issuedByUserId: who.employeeId ?? req?.user?.userId ?? null, expiresAt: null, status: 'active',
        });
      } catch (e: any) {
        if (e?.code !== 11000) throw e;
        if (custom) throw err(409, 'GIFT_CARD_CODE_EXISTS', 'This card code is already in use');
      }
    }
    if (!card) throw err(400, 'GIFT_CARD_CODE_FAILED', 'Could not generate a card code, try again');
    const issued = await this.r.giftCardTransactionModel.create({ storeId, giftCardId: String(card._id), type: 'issue', amount: value, balanceAfter: card.balance, checkoutId: key || null, description: custom ? 'Activated at till' : 'Sold at till' });
    await this.cashIntoShift(storeId, body, value, issued._id);
    return { success: true, data: this.view(card) };
  }

  async topUp(req: any, storeId: string, body: any, employee?: string) {
    await this.who(req, storeId, employee);
    const value = this.amount(body?.amount);
    const code = String(body?.code ?? '').trim().toUpperCase();
    const ref = String(body?.ref ?? '').trim();
    const key = ref ? `pos:topup:${ref}` : '';
    if (key && (await this.ledgerOnce(storeId, 'adjustment', key))) {
      const c: any = await this.r.giftCardModel.findOne({ storeId, code }).lean();
      if (c) return { success: true, data: { ...this.view(c), replayed: true } };
    }
    const c: any = await this.r.giftCardModel.findOneAndUpdate({ storeId, code, status: 'active', isDelete: false }, { $inc: { balance: value } }, { new: true });
    if (!c) throw err(404, 'GIFT_CARD_NOT_FOUND', 'Gift card not found or not active');
    const topped = await this.r.giftCardTransactionModel.create({ storeId, giftCardId: String(c._id), type: 'adjustment', amount: value, balanceAfter: c.balance, checkoutId: key || null, description: 'Top-up at till' });
    await this.cashIntoShift(storeId, body, value, topped._id);
    return { success: true, data: this.view(c) };
  }

  /** Spend `amount` of a card for a till sale (`saleRef` = the sale's idempotency key / local id). Replays return the first result. */
  async redeem(req: any, storeId: string, body: any, employee?: string) {
    await this.who(req, storeId, employee);
    const want = this.amount(body?.amount);
    const code = String(body?.code ?? '').trim().toUpperCase();
    const saleRef = String(body?.saleRef ?? '').trim();
    if (!saleRef) throw err(400, 'GIFT_CARD_REF_REQUIRED', 'saleRef is required');
    const key = `pos:redeem:${saleRef}`;
    const prev: any = await this.ledgerOnce(storeId, 'redeem', key);
    if (prev) {
      const c: any = await this.r.giftCardModel.findById(prev.giftCardId).lean();
      return { success: true, data: { ...this.view(c), redeemed: -prev.amount, replayed: true } };
    }
    const c: any = await this.r.giftCardModel.findOneAndUpdate(
      { storeId, code, status: 'active', isDelete: false, balance: { $gte: want }, $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] },
      { $inc: { balance: -want } }, { new: true },
    );
    if (!c) {
      const known: any = await this.r.giftCardModel.findOne({ storeId, code, isDelete: false }).lean();
      if (!known) throw err(404, 'GIFT_CARD_NOT_FOUND', 'Gift card not found');
      if (known.status !== 'active') throw err(409, 'GIFT_CARD_INACTIVE', 'This gift card is not active');
      throw err(409, 'GIFT_CARD_INSUFFICIENT', `Card balance is only ${known.balance}`);
    }
    await this.r.giftCardTransactionModel.create({ storeId, giftCardId: String(c._id), type: 'redeem', amount: -want, balanceAfter: c.balance, checkoutId: key, description: 'Paid at till' });
    return { success: true, data: { ...this.view(c), redeemed: want } };
  }

  /** Give a redeemed amount back (sale voided / failed after the card was charged). Idempotent per saleRef. */
  async reverse(req: any, storeId: string, body: any, employee?: string) {
    await this.who(req, storeId, employee);
    const saleRef = String(body?.saleRef ?? '').trim();
    const spent: any = await this.ledgerOnce(storeId, 'redeem', `pos:redeem:${saleRef}`);
    if (!spent) throw err(404, 'GIFT_CARD_REDEEM_NOT_FOUND', 'No card payment found for this sale');
    const key = `pos:reverse:${saleRef}`;
    const c0: any = await this.r.giftCardModel.findById(spent.giftCardId).lean();
    if (await this.ledgerOnce(storeId, 'refund', key)) return { success: true, data: { ...this.view(c0), replayed: true } };
    const give = -spent.amount;
    const c: any = await this.r.giftCardModel.findOneAndUpdate({ _id: spent.giftCardId }, { $inc: { balance: give } }, { new: true });
    await this.r.giftCardTransactionModel.create({ storeId, giftCardId: String(c._id), type: 'refund', amount: give, balanceAfter: c.balance, checkoutId: key, description: 'Till payment reversed' });
    return { success: true, data: this.view(c) };
  }
}
