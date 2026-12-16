import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipStrict } from '../common/store-ownership.util';
import { Brand } from './schemas/brand.schema';

const MAX_BRANDS = 500;
const isHttps = (u: unknown) => typeof u === 'string' && /^https:\/\/\S+$/.test(u);

@Injectable()
export class BrandsService {
  constructor(
    @InjectModel(Brand.name) private readonly brandModel: Model<Brand>,
    private readonly databaseService: DatabaseService,
  ) {}

  private get storeModel() { return this.databaseService.repositories.storeModel; }

  async list(storeId: string, sellerId: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    return { success: true, data: await this.brandModel.find({ storeId }).sort({ name: 1 }).lean() };
  }

  /** Create or update by name — saving a brand twice never makes a duplicate. */
  async upsert(storeId: string, sellerId: string, name: string, logoUrl: string | null) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const clean = (name ?? '').trim();
    if (!clean || clean.length > 80) throw new BadRequestException('Brand name is required (max 80 characters)');
    if (logoUrl && !isHttps(logoUrl)) throw new BadRequestException('Logo must be an https image URL');
    const nameKey = clean.toLowerCase();
    if (!(await this.brandModel.exists({ storeId, nameKey })) && (await this.brandModel.countDocuments({ storeId })) >= MAX_BRANDS) {
      throw new BadRequestException(`Cannot have more than ${MAX_BRANDS} brands`);
    }
    const doc = await this.brandModel.findOneAndUpdate(
      { storeId, nameKey },
      { $set: { name: clean, logoUrl: logoUrl || null }, $setOnInsert: { storeId, nameKey } },
      { new: true, upsert: true },
    ).lean();
    return { success: true, data: doc };
  }

  async remove(storeId: string, sellerId: string, brandId: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const res = await this.brandModel.deleteOne({ _id: brandId, storeId });
    if (!res.deletedCount) throw new NotFoundException('Brand not found');
    return { success: true };
  }

  /** Storefront: only brands that have a logo, keyed by lower-cased name. */
  async listPublic(storeId: string) {
    const rows = await this.brandModel.find({ storeId, logoUrl: { $ne: null } }).select('name nameKey logoUrl').lean();
    return { success: true, data: rows };
  }
}
