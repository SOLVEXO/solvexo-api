/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notification.types';
import { storefrontOrigin } from '../common/storefront-origin.util';
import { ProductQuestion, ProductQuestionDocument, QUESTION_STATUSES } from './product-question.schema';
import { cleanAnswer, cleanQuestion } from './product-questions.util';

const PUBLIC_PAGE_SIZE = 20;
const MAX_PER_PRODUCT_PENDING = 30;
/** Across the whole store: stops a script from filling the seller's inbox (and email) product by product. */
const MAX_PER_STORE_PER_HOUR = 100;

@Injectable()
export class ProductQuestionsService {
  constructor(
    @InjectModel(ProductQuestion.name) private readonly model: Model<ProductQuestionDocument>,
    private readonly db: DatabaseService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private fail(e: unknown): never { throw new BadRequestException(e instanceof Error ? e.message : 'Invalid request'); }

  /** Storefront: answered + published questions of one product. Emails are never returned. */
  async publicList(storeId: string, productId: string, pageInput?: unknown) {
    const page = Math.min(500, Math.max(1, Math.floor(Number(pageInput)) || 1));
    // One extra row tells whether there is another page. `_id` keeps the order stable between pages.
    const found = await this.model.find({ storeId, productId, status: 'published' }).sort({ answeredAt: -1, _id: -1 }).skip((page - 1) * PUBLIC_PAGE_SIZE).limit(PUBLIC_PAGE_SIZE + 1).lean();
    const rows = found.slice(0, PUBLIC_PAGE_SIZE);
    return { hasMore: found.length > PUBLIC_PAGE_SIZE, items: rows.map((r: any) => ({ id: String(r._id), askerName: r.askerName, question: r.question, answer: r.answer, answeredAt: r.answeredAt, askedAt: r.createdAt })) };
  }

  /** Storefront: a shopper asks. It waits for the seller to answer; nothing shows until then. */
  async ask(storeId: string, productId: string, body: any) {
    let clean; try { clean = cleanQuestion(body); } catch (e) { this.fail(e); }
    const product: any = await this.db.repositories.productModel.findOne({ _id: productId, storeId, isDelete: false }).select('_id name').lean();
    if (!product) throw new NotFoundException('Product not found');
    const waiting = await this.model.countDocuments({ storeId, productId, status: 'pending' });
    if (waiting >= MAX_PER_PRODUCT_PENDING) throw new BadRequestException('This product has many unanswered questions right now. Please try again later.');
    const recent = await this.model.countDocuments({ storeId, createdAt: { $gte: new Date(Date.now() - 3600_000) } });
    if (recent >= MAX_PER_STORE_PER_HOUR) throw new BadRequestException('This store is receiving too many questions right now. Please try again later.');
    await this.model.create({ storeId, productId, ...clean, status: 'pending' });
    await this.tellSeller(storeId, String(product.name ?? 'a product'), clean!.askerName, clean!.question);
    return { ok: true, message: 'Thanks! Your question was sent. It will appear here once the seller answers.' };
  }

  /** Seller inbox. */
  async sellerList(storeId: string, q: any) {
    const status = QUESTION_STATUSES.includes(q?.status) ? q.status : undefined;
    const page = Math.max(1, Number(q?.page) || 1); const limit = Math.min(50, Math.max(1, Number(q?.limit) || 20));
    const filter: any = { storeId, ...(status ? { status } : {}) };
    const [rows, total, pending] = await Promise.all([
      this.model.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.model.countDocuments(filter),
      this.model.countDocuments({ storeId, status: 'pending' }),
    ]);
    const ids = [...new Set(rows.map((r: any) => r.productId))];
    const products: any[] = ids.length ? await this.db.repositories.productModel.find({ _id: { $in: ids } }).select('name slug').lean() : [];
    const byId = new Map(products.map(p => [String(p._id), p]));
    return {
      items: rows.map((r: any) => ({ id: String(r._id), productId: r.productId, productName: byId.get(String(r.productId))?.name ?? '', productSlug: byId.get(String(r.productId))?.slug ?? null, askerName: r.askerName, askerEmail: r.askerEmail, question: r.question, answer: r.answer, answeredAt: r.answeredAt, status: r.status, askedAt: r.createdAt })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }, pending,
    };
  }

  /** Answer a question (publishes it) or edit the answer. */
  async answer(storeId: string, id: string, body: any) {
    let answer: string; try { answer = cleanAnswer(body?.answer); } catch (e) { this.fail(e); }
    const before: any = await this.model.findOne({ _id: id, storeId }).lean();
    if (!before) throw new NotFoundException('Question not found');
    const firstAnswer = !before.answeredAt;
    const publish = body?.publish !== false;
    const doc: any = await this.model.findOneAndUpdate({ _id: id, storeId }, { $set: { answer, answeredAt: new Date(), status: publish ? 'published' : 'hidden' } }, { new: true }).lean();
    if (!doc) throw new NotFoundException('Question not found');
    const emailed = firstAnswer && publish ? await this.tellAsker(storeId, doc) : false;
    return { ok: true, emailed };
  }

  /** Bell + email to the store owner, bell to staff who can answer. Never fails the shopper's request. */
  private async tellSeller(storeId: string, productName: string, askerName: string, question: string): Promise<void> {
    if (!this.notifications) return;
    try {
      const store: any = await this.db.repositories.storeModel.findById(storeId).select('sellerId').lean();
      if (!store?.sellerId) return;
      const alert = {
        storeId,
        type: NOTIFICATION_TYPES.PRODUCT_QUESTION,
        title: `New question about ${productName}`,
        body: `${askerName} asked: ${question.length > 160 ? `${question.slice(0, 157)}…` : question}`,
        data: { link: `/store/${storeId}/product-questions` },
      };
      await this.notifications.notify({ recipientId: String(store.sellerId), recipientRole: 'seller', ...alert });
      for (const staffId of await this.staffWhoCanAnswer(storeId)) {
        await this.notifications.notify({ recipientId: staffId, recipientRole: 'staff', ...alert });
      }
    } catch { /* the question itself is saved */ }
  }

  /** Active staff of this store whose role may answer (the same permission the answer route asks for). */
  private async staffWhoCanAnswer(storeId: string): Promise<string[]> {
    const { staffMemberModel, roleModel } = this.db.repositories as any;
    const roles: any[] = await roleModel.find({ storeId, isDelete: false, permissions: 'products.edit' }).select('_id').lean();
    if (!roles.length) return [];
    const staff: any[] = await staffMemberModel.find({ storeId, status: 'active', isDelete: false, roleId: { $in: roles.map((r) => String(r._id)) } }).select('_id').lean();
    return staff.map((s) => String(s._id));
  }

  /** Emails the answer to the shopper, once, when they left an address. */
  private async tellAsker(storeId: string, q: any): Promise<boolean> {
    if (!this.notifications || !q.askerEmail) return false;
    try {
      // Claimed before sending, so two saves at the same moment send one email.
      const claim: any = await this.model.updateOne({ _id: q._id, storeId, answerEmailedAt: null }, { $set: { answerEmailedAt: new Date() } });
      if (!claim?.modifiedCount) return false;
      const [store, product]: any[] = await Promise.all([
        this.db.repositories.storeModel.findById(storeId).select('name slug primaryDomain').lean(),
        this.db.repositories.productModel.findOne({ _id: q.productId, storeId }).select('name slug').lean(),
      ]);
      const productUrl = product?.slug ? `${storefrontOrigin(store ?? {})}/product/${product.slug}` : storefrontOrigin(store ?? {});
      const sent = await this.notifications.sendCustomerEmail({
        to: q.askerEmail,
        storeId,
        event: 'question_answered',
        vars: { storeName: store?.name ?? '', customerName: q.askerName, productName: product?.name ?? '', questionText: q.question, answerText: q.answer, productUrl },
        cta: { label: 'View product', url: productUrl },
      });
      if (sent === 'failed') await this.model.updateOne({ _id: q._id, storeId }, { $set: { answerEmailedAt: null } });
      return sent === 'sent';
    } catch {
      return false;
    }
  }

  async setStatus(storeId: string, id: string, status: unknown) {
    if (!QUESTION_STATUSES.includes(status as any)) throw new BadRequestException('Status must be pending, published or hidden');
    const cur: any = await this.model.findOne({ _id: id, storeId }).lean();
    if (!cur) throw new NotFoundException('Question not found');
    if (status === 'published' && !cur.answer) throw new BadRequestException('Write an answer before publishing');
    await this.model.updateOne({ _id: id, storeId }, { $set: { status } });
    return { ok: true };
  }

  async remove(storeId: string, id: string) {
    const r = await this.model.deleteOne({ _id: id, storeId });
    if (!r.deletedCount) throw new NotFoundException('Question not found');
    return { ok: true };
  }
}
