/* eslint-disable prettier/prettier */
import { Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { BookingAgent, BookingAgentDocument } from './schemas/booking-agent.schema';
import { AgentInputDto } from './dto/agent.dto';
import { agentCommission, isValidAgentCode, normalizeAgentCode, suggestAgentCode } from './utils/agent-code.util';

const DAY = 86_400_000;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** Partners with a code and a commission. The seller pays them outside the platform; this only keeps the numbers. */
@Injectable()
export class BookingAgentsService {
  constructor(
    private readonly db: DatabaseService,
    @InjectModel(BookingAgent.name) private readonly agentModel: Model<BookingAgentDocument>,
  ) {}

  private get bookingModel() { return this.db.repositories.bookingModel; }
  private owner(sellerId: string, storeId: string) { return verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId); }

  async list(sellerId: string, storeId: string) {
    await this.owner(sellerId, storeId);
    const rows = await this.agentModel.find({ storeId, isDelete: false }).sort({ name: 1 }).lean();
    return { success: true, data: rows };
  }

  async create(sellerId: string, storeId: string, dto: AgentInputDto) {
    await this.owner(sellerId, storeId);
    const name = (dto.name ?? '').trim();
    if (!name) throw new BadRequestException('Give the agent a name.');
    const code = dto.code ? normalizeAgentCode(dto.code) : suggestAgentCode(name);
    if (!isValidAgentCode(code)) throw new BadRequestException('The code needs 4 to 16 letters or digits.');
    try {
      const doc = await this.agentModel.create({
        storeId, sellerId, name, code, commissionPercent: dto.commissionPercent ?? 0,
        email: dto.email?.trim() || null, phone: dto.phone?.trim() || null, note: dto.note?.trim() || null, status: dto.status ?? 'active',
      });
      return { success: true, data: doc };
    } catch (e: any) {
      if (e?.code === 11000) throw new ConflictException('Another agent already uses that code.');
      throw e;
    }
  }

  async update(sellerId: string, storeId: string, id: string, dto: AgentInputDto) {
    await this.owner(sellerId, storeId);
    const doc = await this.agentModel.findOne({ _id: id, storeId, isDelete: false });
    if (!doc) throw new NotFoundException('Agent not found');
    if (dto.name !== undefined) {
      if (!dto.name.trim()) throw new BadRequestException('Give the agent a name.');
      doc.name = dto.name.trim();
    }
    if (dto.code !== undefined) {
      const code = normalizeAgentCode(dto.code);
      if (!isValidAgentCode(code)) throw new BadRequestException('The code needs 4 to 16 letters or digits.');
      doc.code = code;
    }
    // A new rate applies to bookings made from now on; earlier bookings keep the rate they were made with.
    if (dto.commissionPercent !== undefined) doc.commissionPercent = dto.commissionPercent;
    if (dto.email !== undefined) doc.email = dto.email.trim() || null;
    if (dto.phone !== undefined) doc.phone = dto.phone.trim() || null;
    if (dto.note !== undefined) doc.note = dto.note.trim() || null;
    if (dto.status !== undefined) doc.status = dto.status;
    try { await doc.save(); } catch (e: any) {
      if (e?.code === 11000) throw new ConflictException('Another agent already uses that code.');
      throw e;
    }
    return { success: true, data: doc };
  }

  async remove(sellerId: string, storeId: string, id: string) {
    await this.owner(sellerId, storeId);
    const r = await this.agentModel.updateOne({ _id: id, storeId, isDelete: false }, { $set: { isDelete: true, status: 'inactive' } });
    if (!r.matchedCount) throw new NotFoundException('Agent not found');
    return { success: true };
  }

  /** The active agent behind a code typed by a customer or the seller; null when the box was empty, 400 when the code is wrong. */
  async resolveCode(storeId: string, raw: unknown): Promise<{ agentId: string; agentCode: string; agentCommissionPercent: number } | null> {
    const code = normalizeAgentCode(raw);
    if (!code) return null;
    const agent: any = await this.agentModel.findOne({ storeId, code, isDelete: false, status: 'active' }).select('_id code commissionPercent').lean();
    if (!agent) throw new BadRequestException('That agent code is not valid.');
    return { agentId: String(agent._id), agentCode: agent.code, agentCommissionPercent: Number(agent.commissionPercent) || 0 };
  }

  /** What every agent brought in over a period: bookings, what completed ones were worth, commission earned, paid and still owed. */
  async report(sellerId: string, storeId: string, query: { from?: string; to?: string }) {
    await this.owner(sellerId, storeId);
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(query.to ?? '')) ? String(query.to) : isoDay(new Date());
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(query.from ?? '')) ? String(query.from) : isoDay(new Date(Date.now() - 29 * DAY));
    const rows: any[] = await this.bookingModel.find({
      storeId, agentId: { $ne: null }, date: { $gte: new Date(`${from}T00:00:00.000Z`), $lte: new Date(`${to}T23:59:59.999Z`) },
    }).limit(20000).select('agentId agentCommissionPercent agentPaidAt status price').lean();
    const agents = await this.agentModel.find({ storeId }).select('name code').lean();
    const info = new Map(agents.map((a: any) => [String(a._id), a]));
    const by = new Map<string, { bookings: number; completedValue: number; commission: number; paid: number; owed: number }>();
    for (const b of rows) {
      const id = String(b.agentId);
      const r = by.get(id) ?? { bookings: 0, completedValue: 0, commission: 0, paid: 0, owed: 0 };
      if (['confirmed', 'completed'].includes(b.status)) r.bookings += 1;
      if (b.status === 'completed') {
        const c = agentCommission(b.price, b.agentCommissionPercent);
        r.completedValue += Number(b.price) || 0; r.commission += c;
        if (b.agentPaidAt) r.paid += c; else r.owed += c;
      }
      by.set(id, r);
    }
    const round = (n: number) => Math.round(n * 100) / 100;
    const data = [...by.entries()].map(([id, r]) => ({
      agentId: id, name: (info.get(id) as any)?.name ?? 'Removed agent', code: (info.get(id) as any)?.code ?? '',
      bookings: r.bookings, completedValue: round(r.completedValue), commission: round(r.commission), paid: round(r.paid), owed: round(r.owed),
    })).sort((a, b) => b.owed - a.owed);
    return { success: true, data: { from, to, agents: data } };
  }

  /** The seller paid an agent what they were owed: every completed booking of that agent up to the end date is marked paid, once. */
  async markPaid(sellerId: string, storeId: string, agentId: string, body: { to?: string }) {
    await this.owner(sellerId, storeId);
    const agent = await this.agentModel.findOne({ _id: agentId, storeId }).select('_id').lean();
    if (!agent) throw new NotFoundException('Agent not found');
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.to ?? '')) ? String(body.to) : isoDay(new Date());
    const r = await this.bookingModel.updateMany(
      { storeId, agentId, status: 'completed', agentPaidAt: null, date: { $lte: new Date(`${to}T23:59:59.999Z`) } },
      { $set: { agentPaidAt: new Date() } },
    );
    return { success: true, data: { marked: r.modifiedCount } };
  }
}
