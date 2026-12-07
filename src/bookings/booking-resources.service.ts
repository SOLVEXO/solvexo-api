/* eslint-disable prettier/prettier */
import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { ServiceResource, ServiceResourceDocument } from './schemas/service-resource.schema';

/** Rooms / chairs / machines of a store. Seller-only. */
@Injectable()
export class BookingResourcesService {
  constructor(
    private readonly db: DatabaseService,
    @InjectModel(ServiceResource.name) private readonly resourceModel: Model<ServiceResourceDocument>,
  ) {}

  private assertOwner(sellerId: string, storeId: string) {
    return verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
  }

  async list(sellerId: string, storeId: string) {
    await this.assertOwner(sellerId, storeId);
    return { success: true, data: await this.resourceModel.find({ storeId, isDelete: false }).sort({ name: 1 }).lean() };
  }

  async create(sellerId: string, storeId: string, body: { name?: string }) {
    await this.assertOwner(sellerId, storeId);
    const name = String(body?.name ?? '').trim().slice(0, 80);
    if (!name) throw new BadRequestException('Give the room or equipment a name.');
    if (await this.resourceModel.countDocuments({ storeId, isDelete: false }) >= 50) throw new BadRequestException('You can add up to 50 rooms or equipment.');
    return { success: true, data: await this.resourceModel.create({ storeId, sellerId, name }) };
  }

  async update(sellerId: string, storeId: string, id: string, body: { name?: string; status?: string }) {
    await this.assertOwner(sellerId, storeId);
    const doc = await this.resourceModel.findOne({ _id: id, storeId, isDelete: false });
    if (!doc) throw new NotFoundException('Room or equipment not found');
    if (body?.name !== undefined) { const n = String(body.name).trim().slice(0, 80); if (!n) throw new BadRequestException('Give it a name.'); doc.name = n; }
    if (body?.status === 'active' || body?.status === 'inactive') doc.status = body.status;
    await doc.save();
    return { success: true, data: doc };
  }

  /** Soft delete and take it out of every service that used it (past bookings keep their record). */
  async remove(sellerId: string, storeId: string, id: string) {
    await this.assertOwner(sellerId, storeId);
    const doc = await this.resourceModel.findOne({ _id: id, storeId, isDelete: false });
    if (!doc) throw new NotFoundException('Room or equipment not found');
    doc.isDelete = true; doc.status = 'inactive';
    await doc.save();
    await this.db.repositories.bookableServiceModel.updateMany({ storeId, resourceIds: id }, { $pull: { resourceIds: id } });
    return { success: true };
  }
}
