/* eslint-disable prettier/prettier */
import {
  Controller,
  Post,
  UploadedFile,
  UseInterceptors,
  UseGuards,
  BadRequestException,
  Body,
  Req,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { UploadService } from './upload.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { publicUploadFileFilter, privateUploadFileFilter, assertFileSignature, assertKycDocument, kycFolderForSeller } from './upload-file-validation';
import { pdfProblem } from '../common/pdf-upload-check.util';
import { assertMayUploadFile, assertMayUploadFromUrl } from './upload-access';

@Controller('api/upload')
@UseGuards(JwtAuthGuard)
export class UploadController {
  constructor(private readonly uploadService: UploadService) {}

  // ── PUBLIC file (images, videos) — koi bhi logged-in user ──
  @Post('file')
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024 }, // 100MB
    fileFilter: publicUploadFileFilter,
  }))
  async uploadFile(@UploadedFile() file: Express.Multer.File, @Req() req: any) {
    if (!file) throw new BadRequestException('No file uploaded');
    assertMayUploadFile(req.user, file);
    assertFileSignature(file);
    const result = await this.uploadService.uploadFile(file);
    return { success: true, message: 'File uploaded successfully', data: result };
  }

  // ── PUBLIC image from a pasted URL — the "paste URL instead of a file"
  // option every `ImageUpload` call site offers alongside the default file
  // picker ──
  @Post('from-url')
  async uploadFromUrl(@Req() req: any, @Body('url') url?: string) {
    assertMayUploadFromUrl(req.user);
    if (!url) throw new BadRequestException('url is required');
    const result = await this.uploadService.uploadFromUrl(url);
    return { success: true, message: 'Image uploaded successfully', data: result };
  }

  // ── PRIVATE file (digital products for sale) — sirf seller ──
  @Post('private-file')
  @UseGuards(RolesGuard)
  @Roles('seller')
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: 500 * 1024 * 1024 }, // 500MB
    fileFilter: privateUploadFileFilter,
  }))
  async uploadPrivateFile(@UploadedFile() file: Express.Multer.File, @Req() req: any, @Body('purpose') purpose?: string) {
    if (!file) throw new BadRequestException('No file uploaded');
    // Only a known purpose gets its own folder — anything else (including
    // omitted) keeps the original digital-products default so that flow is
    // never affected by this addition.
    const isKyc = purpose === 'kyc_document';
    if (isKyc) assertKycDocument(file); else assertFileSignature(file);
    // KYC files go in the uploading seller's own folder (see isOwnKycPublicId).
    const folder = isKyc ? kycFolderForSeller(String(req.user.userId)) : undefined;
    const uploaded = await this.uploadService.uploadPrivateFile(file, folder);
    // Told at upload time, not when a paid buyer's download fails.
    const warning = isKyc ? null : await pdfProblem(file);
    const result = warning ? { ...uploaded, warning } : uploaded;
    return {
      success: true,
      message: 'Private file uploaded successfully',
      data: result,
      note: 'Save publicId in your product — URL is not accessible directly',
    };
  }
}
