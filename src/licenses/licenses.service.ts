import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, OnModuleInit, Optional, UnauthorizedException } from '@nestjs/common';
import { DigitalMailerService } from '../digital-access/digital-mailer.service';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { randomBytes } from 'crypto';
import { DatabaseService } from '../database/databaseservice';
import { RedisService } from '../redis/redis.service';
import { decryptCredential, encryptCredential } from '../common/credential-encryption.util';
import { LicenseKey, LicenseKeyDocument } from './license.schema';
import { DigitalKeyStock, DigitalKeyStockDocument } from './key-stock.schema';
import { generateLicenseKey, hashDevice, hashKey, hashToken, isWellFormedKey, normalizeKey, safeEqualHex } from './license-key.util';

export const MAX_KEYS_PER_UPLOAD = 5000;
/** Most copies of a generated-key product one order item may carry (each copy gets its own key). */
export const MAX_KEY_UNITS_PER_ITEM = 50;
const MAX_KEY_LENGTH = 200;

const DEAD_ITEM = ['cancelled', 'refunded'];
const MAX_ATTEMPTS_PER_HOUR = 30; // per store token + per IP

export interface Ctx { ip: string }

@Injectable()
export class LicensesService implements OnModuleInit {
  private readonly logger = new Logger(LicensesService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    @InjectModel(LicenseKey.name) readonly keyModel: Model<LicenseKeyDocument>,
    @Optional() private readonly mailer?: DigitalMailerService,
    // Last + optional so positional-constructor specs keep working.
    @Optional() @InjectModel(DigitalKeyStock.name) readonly stockModel?: Model<DigitalKeyStockDocument>,
  ) {}

  /**
   * One-off, idempotent index change for per-copy keys: keys made before have no `unit` (= copy 1), and the old unique index
   * {storeId, orderItemId} would refuse a second key for the same order item, so it is replaced by {storeId, orderItemId, unit}
   * (which Mongoose creates). Safe to run on every boot; a failure is logged and never stops the app.
   */
  async onModuleInit(): Promise<void> {
    try {
      const filled = await this.keyModel.updateMany({ unit: { $exists: false } }, { $set: { unit: 1 } });
      const indexes: any[] = await this.keyModel.collection.indexes().catch(() => []);
      const old = indexes.find((i) => i.unique && Object.keys(i.key ?? {}).join(',') === 'storeId,orderItemId');
      if (old?.name) await this.keyModel.collection.dropIndex(old.name);
      if (filled.modifiedCount || old) this.logger.warn(`License keys: ${filled.modifiedCount} key(s) marked as copy 1${old ? `, dropped the old unique index ${old.name}` : ''}`);
      await this.keyModel.createIndexes().catch(() => undefined);
    } catch (e: any) {
      this.logger.warn(`License key index migration skipped: ${e?.message ?? e}`);
    }
  }

  // ---------------- issuing ----------------

  /** One key per copy (quantity) of every paid digital order item of a product that has license keys switched on. Idempotent (unique orderItemId + unit). */
  async ensureFromOrders(storeId: string, customerId: string): Promise<void> {
    const { orderModel } = this.db.repositories;
    const orders = await orderModel.find({ userId: customerId, isPaid: true, isDelete: false, 'sellerOrders.storeId': storeId }).limit(200).lean();
    for (const o of orders as any[]) await this.issueForOrderDoc(o, storeId);
  }

  /** Called the moment an order is paid (through the order event hook): the buyer's keys exist at once, so the seller sees
   *  them and the buyer's /licenses page shows them without anyone having to open it first. Idempotent. */
  async issueForOrder(orderId: string): Promise<number> {
    const order: any = await this.db.repositories.orderModel.findOne({ _id: orderId, isPaid: true, isDelete: false }).lean();
    if (!order) return 0;
    let issued = 0;
    for (const storeId of new Set<string>((order.sellerOrders ?? []).map((so: any) => String(so.storeId)))) {
      issued += await this.issueForOrderDoc(order, storeId, true);
    }
    return issued;
  }

  /** One key per paid digital item of one order for one store, when the product has license keys switched on. Returns how many were created.
   *  `notify` = e-mail the key to the buyer (only the payment-time path does: a key created later because the buyer opened /licenses
   *  for an old order must not surprise them with a mail). A mail problem never fails the purchase. */
  private async issueForOrderDoc(o: any, storeId: string, notify = false): Promise<number> {
    const { productModel } = this.db.repositories;
    let created = 0;
    for (const so of o.sellerOrders ?? []) {
      if (so.storeId !== storeId) continue;
      for (const item of so.items ?? []) {
        if (item.type !== 'digital' || DEAD_ITEM.includes(item.status)) continue;
        const p: any = await productModel.findOne({ _id: item.productId, storeId }).select('digital name').lean();
        const cfg = p?.digital?.licenseKeys;
        const fromStock = !!p?.digital?.keyStock?.enabled;
        if (!cfg?.enabled && !fromStock) continue;
        // Stock keys stay one per order item (checkout enforces it); generated keys are one per copy bought.
        const units = fromStock ? 1 : Math.min(MAX_KEY_UNITS_PER_ITEM, Math.max(1, Math.floor(Number(item.quantity) || 1)));
        const limit = fromStock ? 1 : Number(cfg.activationLimit) > 0 ? Number(cfg.activationLimit) : 1;
        const madeNow: string[] = [];
        for (let unit = 1; unit <= units; unit++) {
          const exists = await this.keyModel.exists({ storeId, orderItemId: String(item._id), unit });
          if (exists) continue;
          let key: string;
          if (fromStock) {
            // Pre-loaded keys: claim one atomically. Out of keys => nothing is issued now; restocking (addStock) fulfils waiting orders.
            const claimed = await this.claimStockKey(storeId, String(item.productId), String(item._id), String(o._id), String(o.userId));
            if (!claimed) continue;
            key = claimed;
          } else key = generateLicenseKey();
          try {
            await this.keyModel.create({
              storeId, productId: String(item.productId), customerId: String(o.userId), orderId: String(o._id), orderItemId: String(item._id), unit,
              keyHash: hashKey(key), keyEnc: encryptCredential(key, 'INTEGRATIONS'), keyHint: key.slice(-4), activationLimit: limit,
            });
            created++;
            madeNow.push(key);
          } catch (e: any) {
            if (e?.code !== 11000) throw e; // a parallel call created it first
          }
        }
        // One mail per purchase, all its keys in it (a mail value is one line, so the keys are separated by " | ").
        if (notify && this.mailer && madeNow.length) {
          void Promise.resolve(this.mailer.licenseKeyIssued(storeId, String(o.userId), p?.name ?? item.name ?? 'your purchase', madeNow.join('  |  '), limit)).catch(() => undefined);
        }
      }
    }
    return created;
  }

  // ---------------- stock of pre-loaded keys (game keys, voucher codes, serials) ----------------

  private get stock(): Model<DigitalKeyStockDocument> {
    if (!this.stockModel) throw new BadRequestException('Key stock is not available');
    return this.stockModel;
  }

  /** Claims the oldest available key for one order item. Idempotent per item: a retry after a crash returns the SAME key. */
  async claimStockKey(storeId: string, productId: string, orderItemId: string, orderId: string, customerId: string): Promise<string | null> {
    if (!this.stockModel) return null;
    const mine: any = await this.stockModel.findOne({ storeId, orderItemId }).select('+keyEnc').lean();
    if (mine) return decryptCredential(mine.keyEnc, 'INTEGRATIONS');
    const claimed: any = await this.stockModel.findOneAndUpdate(
      { storeId, productId, status: 'available' },
      { $set: { status: 'sold', orderItemId, orderId, customerId, soldAt: new Date() } },
      { sort: { createdAt: 1 } }, // default: the document as it was before the update (same _id)
    );
    if (!claimed) return null;
    const row: any = await this.stockModel.findOne({ _id: claimed._id }).select('+keyEnc').lean();
    return row ? decryptCredential(row.keyEnc, 'INTEGRATIONS') : null;
  }

  /** How many keys are ready to sell (checkout uses this to refuse a sale it could not fulfil). */
  async availableKeys(storeId: string, productId: string): Promise<number> {
    if (!this.stockModel) return 0;
    return this.stockModel.countDocuments({ storeId, productId, status: 'available' });
  }

  async stockStats(storeId: string, productId: string) {
    await this.assertProduct(storeId, productId);
    const [available, sold, waitingForKey] = await Promise.all([
      this.stock.countDocuments({ storeId, productId, status: 'available' }),
      this.stock.countDocuments({ storeId, productId, status: 'sold' }),
      this.waitingForKey(storeId, productId),
    ]);
    return { available, sold, waitingForKey };
  }

  /** Paid digital items of this product that have no key yet (the shop sold out of keys before the seller restocked). */
  private async waitingForKey(storeId: string, productId: string): Promise<number> {
    const agg: any[] = await this.db.repositories.orderModel.aggregate([
      { $match: { isPaid: true, isDelete: false, 'sellerOrders.storeId': storeId } },
      { $unwind: '$sellerOrders' },
      { $match: { 'sellerOrders.storeId': storeId } },
      { $unwind: '$sellerOrders.items' },
      { $match: { 'sellerOrders.items.productId': productId, 'sellerOrders.items.type': 'digital', 'sellerOrders.items.status': { $nin: DEAD_ITEM } } },
      { $count: 'n' },
    ]);
    const paid = agg[0]?.n ?? 0;
    const issued = await this.keyModel.countDocuments({ storeId, productId });
    return Math.max(0, paid - issued);
  }

  private async assertProduct(storeId: string, productId: string) {
    const p: any = await this.db.repositories.productModel.findOne({ _id: productId, storeId, isDelete: false }).select('name type').lean().catch(() => null);
    if (!p || p.type !== 'digital') throw new NotFoundException('Digital product not found');
    return p;
  }

  /** Seller adds keys (one per line / array). Duplicates inside the upload or already in this store are skipped and counted. Waiting buyers are served at once. */
  async addStock(storeId: string, productId: string, keysIn: unknown) {
    await this.assertProduct(storeId, productId);
    if (!Array.isArray(keysIn)) throw new BadRequestException('keys must be an array');
    if (keysIn.length > MAX_KEYS_PER_UPLOAD) throw new BadRequestException(`At most ${MAX_KEYS_PER_UPLOAD} keys per upload`);
    const seen = new Set<string>();
    const docs: any[] = [];
    let invalid = 0;
    let duplicates = 0;
    for (const raw of keysIn) {
      const key = typeof raw === 'string' ? raw.trim() : '';
      if (normalizeKey(key).length < 4 || key.length > MAX_KEY_LENGTH) { invalid++; continue; }
      const h = hashKey(key);
      if (seen.has(h)) { duplicates++; continue; }
      seen.add(h);
      docs.push({ storeId, productId, keyHash: h, keyEnc: encryptCredential(key, 'INTEGRATIONS'), keyHint: key.slice(-4), status: 'available' });
    }
    let added = 0;
    if (docs.length) {
      try {
        const res: any = await this.stock.insertMany(docs, { ordered: false });
        added = Array.isArray(res) ? res.length : docs.length;
      } catch (e: any) {
        // unordered insert: the non-duplicates are saved, the duplicate-key ones are reported
        if (e?.code !== 11000 && !Array.isArray(e?.writeErrors)) throw e;
        const failed = Array.isArray(e?.writeErrors) ? e.writeErrors.length : 1;
        duplicates += failed;
        added = docs.length - failed;
      }
    }
    const served = added > 0 ? await this.fulfilWaiting(storeId, productId) : 0;
    return { added, duplicates, invalid, servedWaitingOrders: served, ...(await this.stockStats(storeId, productId)) };
  }

  /** After a restock: paid orders that were waiting for a key get it now (idempotent; oldest first; the buyer is mailed). */
  async fulfilWaiting(storeId: string, productId: string): Promise<number> {
    const orders: any[] = await this.db.repositories.orderModel
      .find({ isPaid: true, isDelete: false, 'sellerOrders.storeId': storeId, 'sellerOrders.items.productId': productId })
      .sort({ createdAt: 1 })
      .limit(200)
      .lean();
    let n = 0;
    for (const o of orders) {
      if (!(await this.availableKeys(storeId, productId))) break;
      n += await this.issueForOrderDoc(o, storeId, true);
    }
    return n;
  }

  /** Seller removes one unsold key (a sold key can never be removed). */
  async removeStockKey(storeId: string, productId: string, id: string) {
    const r = await this.stock.deleteOne({ _id: id, storeId, productId, status: 'available' }).catch(() => ({ deletedCount: 0 }));
    if (!r.deletedCount) throw new NotFoundException('Key not found or already sold');
    return { success: true };
  }

  /** Seller list: hints only, never the key itself. */
  async listStock(storeId: string, productId: string, pg: { page: number; limit: number; skip: number }, status?: string) {
    await this.assertProduct(storeId, productId);
    const filter: any = { storeId, productId, ...(status === 'available' || status === 'sold' ? { status } : {}) };
    const [rows, total] = await Promise.all([
      this.stock.find(filter).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).lean(),
      this.stock.countDocuments(filter),
    ]);
    return { items: rows.map((r: any) => ({ id: String(r._id), keyHint: r.keyHint, status: r.status, orderId: r.orderId, soldAt: r.soldAt, createdAt: r.createdAt })), total, page: pg.page, limit: pg.limit };
  }

  /** An item that was cancelled / refunded kills its key (checked on every validation too). */
  private async itemAlive(k: LicenseKeyDocument): Promise<boolean> {
    const o: any = await this.db.repositories.orderModel.findOne({ _id: k.orderId, isDelete: false }).lean();
    const it = o?.sellerOrders?.flatMap((s: any) => s.items).find((i: any) => String(i._id) === k.orderItemId);
    return !!it && !DEAD_ITEM.includes(it.status);
  }

  // ---------------- buyer ----------------

  async listMine(storeId: string, customerId: string) {
    await this.ensureFromOrders(storeId, customerId);
    const rows = await this.keyModel.find({ storeId, customerId, status: 'active' }).select('+keyEnc').lean();
    const out: any[] = [];
    for (const r of rows) {
      if (!(await this.itemAlive(r as any))) continue;
      out.push({ id: String(r._id), productId: r.productId, unit: (r as any).unit ?? 1, key: decryptCredential(r.keyEnc, 'INTEGRATIONS'), activationLimit: r.activationLimit, activations: r.activations.length });
    }
    return out;
  }

  // ---------------- seller ----------------

  async newApiToken(storeId: string): Promise<{ token: string }> {
    const token = `lk_${randomBytes(24).toString('hex')}`;
    await this.db.repositories.storeModel.updateOne({ _id: storeId }, { $set: { licenseApiTokenHash: hashToken(token) } });
    return { token }; // shown once; only the hash is stored
  }

  async listForStore(storeId: string, pg: { page: number; limit: number; skip: number } = { page: 1, limit: 20, skip: 0 }, status?: string) {
    const filter: any = { storeId, ...(status === 'active' || status === 'revoked' ? { status } : {}) };
    const [rows, total] = await Promise.all([
      this.keyModel.find(filter).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).lean(),
      this.keyModel.countDocuments(filter),
    ]);
    const products: any[] = await this.db.repositories.productModel.find({ _id: { $in: rows.map((r) => r.productId) }, storeId }).select('name').lean();
    const name = new Map(products.map((p) => [String(p._id), p.name]));
    const items = rows.map((r) => ({ id: String(r._id), productId: r.productId, productName: name.get(String(r.productId)) ?? 'Deleted product', customerId: r.customerId, orderId: r.orderId, keyHint: r.keyHint, unit: (r as any).unit ?? 1, status: r.status, activationLimit: r.activationLimit, activations: r.activations.length, createdAt: (r as any).createdAt }));
    return { items, total, page: pg.page, limit: pg.limit };
  }

  private async forStore(storeId: string, id: string) {
    const k = await this.keyModel.findOne({ _id: id, storeId }).catch(() => null);
    if (!k) throw new NotFoundException('License not found');
    return k;
  }

  async sellerRevoke(storeId: string, id: string) { const k = await this.forStore(storeId, id); k.status = 'revoked'; await k.save(); return { success: true }; }
  async sellerResetActivations(storeId: string, id: string) { const k = await this.forStore(storeId, id); k.activations = []; await k.save(); return { success: true }; }

  // ---------------- public API (per-store token) ----------------

  private async storeFromToken(token: string, ctx: Ctx): Promise<string> {
    if (typeof token !== 'string' || !/^lk_[a-f0-9]{48}$/.test(token)) throw new UnauthorizedException('Invalid API token');
    const hits = await this.redis.incrWithTtl(`lic:ip:${ctx.ip}`, 3600);
    if (hits > MAX_ATTEMPTS_PER_HOUR * 4) throw new HttpException('Too many requests', HttpStatus.TOO_MANY_REQUESTS);
    const th = hashToken(token);
    const store: any = await this.db.repositories.storeModel.findOne({ licenseApiTokenHash: th, isDelete: false }).select('+licenseApiTokenHash').lean();
    if (!store || !safeEqualHex(store.licenseApiTokenHash, th)) throw new UnauthorizedException('Invalid API token');
    return String(store._id);
  }

  private async load(storeId: string, rawKey: string) {
    if (!isWellFormedKey(rawKey)) return null;
    const hits = await this.redis.incrWithTtl(`lic:key:${storeId}:${hashKey(rawKey).slice(0, 16)}`, 3600);
    if (hits > MAX_ATTEMPTS_PER_HOUR) throw new HttpException('Too many requests for this key', HttpStatus.TOO_MANY_REQUESTS);
    const k = await this.keyModel.findOne({ storeId, keyHash: hashKey(rawKey) });
    if (!k || !safeEqualHex(k.keyHash, hashKey(rawKey))) return null;
    return k;
  }

  /** Same response for unknown / revoked / refunded keys: valid=false, no reason that helps a guesser. */
  async validate(token: string, body: { key: string; deviceId?: string; activate?: boolean }, ctx: Ctx) {
    const storeId = await this.storeFromToken(token, ctx);
    const st: any = await this.db.repositories.storeModel.findOne({ _id: storeId }).select('digitalDisabled').lean();
    if (st?.digitalDisabled) return { valid: false };
    const k = await this.load(storeId, body?.key);
    if (!k || k.status !== 'active' || !(await this.itemAlive(k))) return { valid: false };
    let activated = false;
    if (body.activate) {
      if (!body.deviceId) throw new BadRequestException('deviceId is required to activate');
      const dh = hashDevice(storeId, body.deviceId);
      const now = new Date();
      const known = k.activations.find((a) => a.deviceHash === dh);
      if (known) { known.lastSeen = now; activated = true; await k.save(); }
      else {
        // atomic: only add while below the limit
        const r = await this.keyModel.updateOne(
          { _id: k._id, status: 'active', [`activations.${k.activationLimit - 1}`]: { $exists: false }, 'activations.deviceHash': { $ne: dh } },
          { $push: { activations: { deviceHash: dh, ip: ctx.ip, firstSeen: now, lastSeen: now } } },
        );
        if (!r.modifiedCount) return { valid: true, activated: false, reason: 'activation_limit_reached', activationsLeft: 0, activationLimit: k.activationLimit };
        activated = true;
      }
    }
    const fresh = await this.keyModel.findById(k._id).lean();
    const used = fresh?.activations.length ?? 0;
    return { valid: true, activated, activationLimit: k.activationLimit, activationsLeft: Math.max(0, k.activationLimit - used) };
  }

  async deactivate(token: string, body: { key: string; deviceId: string }, ctx: Ctx) {
    const storeId = await this.storeFromToken(token, ctx);
    if (!body?.deviceId) throw new BadRequestException('deviceId is required');
    const k = await this.load(storeId, body?.key);
    if (!k) return { success: true }; // never reveal whether the key exists
    await this.keyModel.updateOne({ _id: k._id }, { $pull: { activations: { deviceHash: hashDevice(storeId, body.deviceId) } } });
    return { success: true };
  }
}
