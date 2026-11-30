import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { UploadService } from '../upload/upload.service';
import { StorefrontCachePurgeService } from '../storefront/storefront-cache-purge.service';
import { StoreFont, StoreFontDocument } from './store-font.schema';
import {
  FONT_MAX_BYTES, MAX_FONTS_PER_STORE, detectFontFormat, normaliseFamily, normaliseStyle, normaliseWeight,
} from './font-file.util';

type UploadedFont = { originalname?: string; buffer?: Buffer; size?: number };
const view = (f: any) => ({ _id: String(f._id), family: f.family, weight: f.weight, style: f.style, format: f.format, url: f.url, bytes: f.bytes ?? 0 });

@Injectable()
export class StoreFontsService {
  private readonly logger = new Logger(StoreFontsService.name);

  constructor(
    @InjectModel(StoreFont.name) private readonly model: Model<StoreFontDocument>,
    private readonly databaseService: DatabaseService,
    private readonly uploadService: UploadService,
  ) {}

  private async assertOwner(storeId: string, sellerId: string) {
    if (!isValidObjectId(storeId)) throw new BadRequestException('Invalid store id');
    await verifyStoreOwnershipOrForbidden(this.databaseService.repositories.storeModel, storeId, sellerId);
  }

  async list(storeId: string, sellerId: string) {
    await this.assertOwner(storeId, sellerId);
    const rows = await this.model.find({ storeId }).sort({ family: 1, weight: 1 }).lean();
    return { success: true, data: rows.map(view) };
  }

  /** Public (the storefront loads these as @font-face): only what is needed to draw the font. */
  async listPublic(storeId: string) {
    if (!isValidObjectId(storeId)) throw new BadRequestException('Invalid store id');
    const rows = await this.model.find({ storeId }).sort({ family: 1, weight: 1 }).lean();
    return { success: true, data: rows.map(r => ({ family: r.family, weight: r.weight, style: r.style, format: r.format, url: r.url })) };
  }

  async upload(storeId: string, sellerId: string, file: UploadedFont | undefined, body: { family?: unknown; weight?: unknown; style?: unknown }) {
    await this.assertOwner(storeId, sellerId);
    if (!file?.buffer) throw new BadRequestException('Choose a font file (woff2, woff, ttf or otf).');
    if (file.buffer.length > FONT_MAX_BYTES) throw new BadRequestException('A font file can be at most 2 MB. Use the woff2 version if you have one.');
    const format = detectFontFormat(file.buffer);
    if (!format) throw new BadRequestException('That file is not a font. Upload a woff2, woff, ttf or otf file.');
    const family = normaliseFamily(body.family);
    if (!family) throw new BadRequestException('Give the font a name: letters, numbers, spaces and dashes only (2 to 60 characters).');
    const weight = body.weight === undefined || body.weight === '' ? 400 : normaliseWeight(body.weight);
    if (weight === null) throw new BadRequestException('Weight must be 100, 200 ... 900.');
    const style = body.style === undefined || body.style === '' ? 'normal' : normaliseStyle(body.style);
    if (style === null) throw new BadRequestException('Style must be normal or italic.');

    const existing = await this.model.findOne({ storeId, family, weight, style }).lean();
    if (!existing && (await this.model.countDocuments({ storeId })) >= MAX_FONTS_PER_STORE) {
      throw new ConflictException(`A store can have up to ${MAX_FONTS_PER_STORE} font files. Remove one first.`);
    }

    // Always stored as a plain public raw file, whatever the browser called it.
    const uploaded = await this.uploadService.uploadFile(
      { ...(file as object), mimetype: 'application/octet-stream' } as Express.Multer.File,
      { folder: `store-fonts/${storeId}` },
    );
    let row: any;
    try {
      row = await this.model.findOneAndUpdate(
        { storeId, family, weight, style },
        { $set: { format, url: uploaded.url, publicId: uploaded.publicId, bytes: file.buffer.length } },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      ).lean();
    } catch (err) {
      await this.dropAsset(uploaded.publicId);
      throw err;
    }
    if (existing?.publicId && existing.publicId !== uploaded.publicId) await this.dropAsset(existing.publicId);
    StorefrontCachePurgeService.purge(storeId);
    return { success: true, message: 'Font uploaded.', data: view(row) };
  }

  async remove(storeId: string, sellerId: string, fontId: string) {
    await this.assertOwner(storeId, sellerId);
    if (!isValidObjectId(fontId)) throw new NotFoundException('Font not found');
    const row = await this.model.findOneAndDelete({ _id: fontId, storeId }).lean();
    if (!row) throw new NotFoundException('Font not found');
    await this.dropAsset(row.publicId);
    StorefrontCachePurgeService.purge(storeId);
    return { success: true, message: 'Font removed.' };
  }

  /** A file that cannot be deleted from storage must never block the seller; it is only logged. */
  private async dropAsset(publicId: string) {
    try { await this.uploadService.deleteFile(publicId, 'raw'); } catch (err) { this.logger.warn(`Could not delete font asset ${publicId}: ${(err as Error)?.message}`); }
  }
}
