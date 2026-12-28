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
import { memoryStorage, diskStorage } from 'multer';
import { tmpdir } from 'node:os';
import { open, readFile, unlink } from 'node:fs/promises';
import { UploadService } from './upload.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { publicUploadFileFilter, privateUploadFileFilter, assertFileSignature, assertKycDocument, kycFolderForSeller } from './upload-file-validation';
import { pdfProblem, PDF_CHECK_MAX_BYTES } from '../common/pdf-upload-check.util';
import { assertMayUploadFile, assertMayUploadFromUrl, refuseGuestUpload } from './upload-access';

/** The first bytes are all the type check reads; the file itself stays on disk. */
async function fileHead(path: string): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const head = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return head.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

@Controller('api/upload')
@UseGuards(JwtAuthGuard)
export class UploadController {
  constructor(private readonly uploadService: UploadService) {}

  // ── PUBLIC file (images, videos) — koi bhi logged-in user ──
  @Post('file')
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024 }, // 100MB
    fileFilter: refuseGuestUpload(publicUploadFileFilter),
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
    // On disk, not in memory: a few large uploads at once would otherwise exhaust the server.
    storage: diskStorage({ destination: tmpdir() }),
    limits: { fileSize: 500 * 1024 * 1024 }, // 500MB
    fileFilter: privateUploadFileFilter,
  }))
  async uploadPrivateFile(@UploadedFile() file: Express.Multer.File, @Req() req: any, @Body('purpose') purpose?: string) {
    if (!file) throw new BadRequestException('No file uploaded');
    try {
      // Only a known purpose gets its own folder — anything else (including
      // omitted) keeps the original digital-products default so that flow is
      // never affected by this addition.
      const isKyc = purpose === 'kyc_document';
      const check = { originalname: file.originalname, mimetype: file.mimetype, size: file.size, buffer: await fileHead(file.path) };
      if (isKyc) assertKycDocument(check); else assertFileSignature(check);
      // KYC files go in the uploading seller's own folder (see isOwnKycPublicId).
      const folder = isKyc ? kycFolderForSeller(String(req.user.userId)) : undefined;
      const uploaded = await this.uploadService.uploadPrivateFile(file, folder);
      // Told at upload time, not when a paid buyer's download fails.
      const buffer = !isKyc && file.size <= PDF_CHECK_MAX_BYTES ? await readFile(file.path) : null;
      const warning = buffer ? await pdfProblem({ originalname: file.originalname, mimetype: file.mimetype, size: file.size, buffer }) : null;
      const result = warning ? { ...uploaded, warning } : uploaded;
      return {
        success: true,
        message: 'Private file uploaded successfully',
        data: result,
        note: 'Save publicId in your product — URL is not accessible directly',
      };
    } finally {
      await unlink(file.path).catch(() => undefined);
    }
  }
}
