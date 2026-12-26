/* eslint-disable prettier/prettier */
import { loadStoreClock, storeToday } from '../common/store-timezone.util';
import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { ServiceProvider, ServiceProviderDocument } from './schemas/service-provider.schema';
import { ProviderInputDto } from './dto/provider.dto';

/** Staff members of a store (who takes the appointments). Seller-only; customers only ever see name + photo through the slots engine. */
@Injectable()
export class BookingProvidersService {
  constructor(
    private readonly db: DatabaseService,
    @InjectModel(ServiceProvider.name) private readonly providerModel: Model<ServiceProviderDocument>,
  ) {}

  private async assertOwner(sellerId: string, storeId: string) {
    return verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
  }

  /** Every service id must be a live service of THIS store. */
  private async cleanServiceIds(storeId: string, ids: string[]): Promise<string[]> {
    const unique = [...new Set(ids.map(String))];
    if (!unique.length) return [];
    const found = await this.db.repositories.bookableServiceModel.countDocuments({ _id: { $in: unique }, storeId, isDelete: false });
    if (found !== unique.length) throw new BadRequestException('One of the chosen services does not belong to this store.');
    return unique;
  }

  /** The staff id must be an active staff member of THIS store and not already linked to another provider. */
  private async cleanStaffId(storeId: string, staffId: string | undefined, selfId?: string): Promise<string | null> {
    if (!staffId) return null;
    const staff = await this.db.repositories.staffMemberModel.findOne({ _id: staffId, storeId }).select('_id').lean();
    if (!staff) throw new BadRequestException('That staff login does not belong to this store.');
    const taken = await this.providerModel.findOne({ storeId, staffId, isDelete: false, ...(selfId ? { _id: { $ne: selfId } } : {}) }).select('name').lean();
    if (taken) throw new BadRequestException(`That staff login is already linked to ${taken.name}.`);
    return String(staffId);
  }

  /** The provider a staff login is linked to (null = the login is not restricted to one person's calendar). */
  async providerIdForStaff(storeId: string, staffId: string): Promise<string | null> {
    const p = await this.providerModel.findOne({ storeId, staffId, isDelete: false }).select('_id').lean();
    return p ? String(p._id) : null;
  }

  private rules(dto: ProviderInputDto) {
    for (const r of dto.weeklyRules ?? []) if (r.endTime <= r.startTime) throw new BadRequestException('Each working day must end after it starts.');
    for (const e of dto.exceptions ?? []) if (e.type === 'custom' && (!e.customStart || !e.customEnd || e.customEnd <= e.customStart)) throw new BadRequestException('Special hours need a start and a later end time.');
    return {
      weeklyRules: (dto.weeklyRules ?? []).map((r) => ({ dayOfWeek: r.dayOfWeek, startTime: r.startTime, endTime: r.endTime })),
      exceptions: (dto.exceptions ?? []).map((e) => ({ date: new Date(e.date), type: e.type, ...(e.type === 'custom' ? { customStart: e.customStart, customEnd: e.customEnd } : {}) })),
    };
  }

  async list(sellerId: string, storeId: string) {
    await this.assertOwner(sellerId, storeId);
    const rows = await this.providerModel.find({ storeId, isDelete: false }).sort({ name: 1 }).lean();
    return { success: true, data: rows };
  }

  async create(sellerId: string, storeId: string, dto: ProviderInputDto) {
    await this.assertOwner(sellerId, storeId);
    const name = (dto.name ?? '').trim();
    if (!name) throw new BadRequestException('Give the staff member a name.');
    const serviceIds = await this.cleanServiceIds(storeId, dto.serviceIds ?? []);
    const doc = await this.providerModel.create({
      storeId, sellerId, name, image: dto.image || null, serviceIds, staffId: await this.cleanStaffId(storeId, dto.staffId), commissionPercent: dto.commissionPercent ?? 0, status: dto.status ?? 'active', ...this.rules(dto),
    });
    return { success: true, data: doc };
  }

  async update(sellerId: string, storeId: string, id: string, dto: ProviderInputDto) {
    await this.assertOwner(sellerId, storeId);
    const doc = await this.providerModel.findOne({ _id: id, storeId, isDelete: false });
    if (!doc) throw new NotFoundException('Staff member not found');
    if (dto.name !== undefined) {
      if (!dto.name.trim()) throw new BadRequestException('Give the staff member a name.');
      doc.name = dto.name.trim();
    }
    if (dto.image !== undefined) doc.image = dto.image || null;
    if (dto.serviceIds !== undefined) doc.serviceIds = await this.cleanServiceIds(storeId, dto.serviceIds);
    if (dto.commissionPercent !== undefined) doc.commissionPercent = dto.commissionPercent;
    if (dto.status !== undefined) doc.status = dto.status;
    if (dto.staffId !== undefined) doc.staffId = await this.cleanStaffId(storeId, dto.staffId, String(doc._id));
    if (dto.weeklyRules !== undefined || dto.exceptions !== undefined) {
      const r = this.rules({ weeklyRules: dto.weeklyRules ?? (doc.weeklyRules as any), exceptions: dto.exceptions ?? (doc.exceptions as any) } as ProviderInputDto);
      if (dto.weeklyRules !== undefined) doc.weeklyRules = r.weeklyRules;
      if (dto.exceptions !== undefined) doc.exceptions = r.exceptions as any;
    }
    await doc.save();
    return { success: true, data: doc };
  }

  /** Soft delete: past bookings keep the name. Upcoming bookings of this person are NOT moved (the seller does that from the calendar). */
  async remove(sellerId: string, storeId: string, id: string) {
    await this.assertOwner(sellerId, storeId);
    const doc = await this.providerModel.findOne({ _id: id, storeId, isDelete: false });
    if (!doc) throw new NotFoundException('Staff member not found');
    doc.isDelete = true;
    doc.status = 'inactive';
    await doc.save();
    const upcoming = await this.db.repositories.bookingModel.countDocuments({ storeId, providerId: id, status: { $in: ['pending_payment', 'confirmed'] }, date: { $gte: storeToday(await loadStoreClock(this.db.repositories.storeModel, storeId)) } });
    return { success: true, data: { upcomingBookings: upcoming } };
  }
}
