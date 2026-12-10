/* eslint-disable prettier/prettier */
import { Injectable, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { v2 as cloudinary } from 'cloudinary';
import * as streamifier from 'streamifier';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import {
  PREVIEW_PDF_PAGE_COUNT,
  PREVIEW_CLIP_SECONDS,
  PREVIEW_IMAGE_MAX_WIDTH,
  PREVIEW_WATERMARK_TEXT,
  PREVIEW_URL_TTL_SECONDS,
  PREVIEW_SOURCE_FOLDER,
} from '../products/constants/preview.constants';

@Injectable()
export class UploadService {
  constructor(private readonly configService: ConfigService) {
    cloudinary.config({
      cloud_name: this.configService.get<string>('CLOUDINARY_CLOUD_NAME'),
      api_key: this.configService.get<string>('CLOUDINARY_API_KEY'),
      api_secret: this.configService.get<string>('CLOUDINARY_API_SECRET'),
    });
  }

  // Best-effort — a Cloudinary-side failure (already gone, transient network
  // issue) should never block the caller's own DB-row deletion; callers log
  // and swallow, matching how every other "cleanup" side effect in this
  // codebase (e.g. activity-log writes) is treated as non-blocking.
  async deleteFile(publicId: string, resourceType: string): Promise<void> {
    await cloudinary.uploader.destroy(publicId, { resource_type: resourceType as any });
  }

  // ── DIRECT (browser → Cloudinary) image upload ──
  // The API only signs the request and later verifies the result; the image bytes
  // never pass through this server (which made uploads slow / drop mid-way).
  static readonly DIRECT_IMAGE_FORMATS = 'jpg,jpeg,png,webp,gif,avif';

  signDirectImageUpload(folder: string) {
    const timestamp = Math.round(Date.now() / 1000);
    const params = { allowed_formats: UploadService.DIRECT_IMAGE_FORMATS, folder, timestamp };
    const signature = cloudinary.utils.api_sign_request(params, this.configService.get<string>('CLOUDINARY_API_SECRET') as string);
    return {
      cloudName: this.configService.get<string>('CLOUDINARY_CLOUD_NAME'),
      apiKey: this.configService.get<string>('CLOUDINARY_API_KEY'),
      timestamp, folder, allowedFormats: params.allowed_formats, signature,
    };
  }

  /** Reads the real asset from Cloudinary (never trusts client-reported values). */
  async getDirectUploadedImage(publicId: string, folderPrefix: string) {
    if (!publicId || !publicId.startsWith(folderPrefix) || publicId.includes('..')) {
      throw new BadRequestException('Invalid upload reference');
    }
    try {
      const r: any = await cloudinary.api.resource(publicId, { resource_type: 'image' });
      return {
        url: r.secure_url as string, publicId: r.public_id as string, resourceType: 'image',
        width: r.width as number | undefined, height: r.height as number | undefined,
        bytes: r.bytes as number | undefined, format: r.format as string | undefined,
      };
    } catch {
      throw new BadRequestException('Upload not found. Please try again.');
    }
  }

  // ── PUBLIC upload ──
  // `options` lets a caller that needs Cloudinary-side resize/optimization (e.g.
  // promotional creatives, which used to go through a separate CloudinaryStorage
  // multer path just for this) opt in without changing the default behavior for
  // every other existing caller of this method.
  async uploadFile(
    file: Express.Multer.File,
    options?: { folder?: string; maxDimension?: number },
  ): Promise<{ url: string; publicId: string; resourceType: string; width?: number; height?: number }> {
    const resourceType = this.getResourceType(file.mimetype);
    const folder = options?.folder ?? (resourceType === 'raw' ? 'uploads/documents' : `uploads/${resourceType}s`);
    // DEV ONLY (G5.7 real-backend flows): the isolated dev stack has no storage credentials. With DEV_UPLOAD_STUB=true the file is not sent
    // anywhere; a placeholder URL comes back so the flows can exercise the routes. Fail-closed (G5.8): see devUploadStubActive.
    if (devUploadStubActive(process.env)) {
      const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      return { url: `https://dev-upload.invalid/${folder}/${id}`, publicId: `${folder}/${id}`, resourceType };
    }
    const transformation =
      options?.maxDimension && resourceType === 'image'
        ? [{ width: options.maxDimension, height: options.maxDimension, crop: 'limit' }, { quality: 'auto' }, { fetch_format: 'auto' }]
        : undefined;

    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder,
          resource_type: resourceType as any,
          type: 'upload',
          ...(transformation ? { transformation } : {}),
        },
        (error, result) => {
          if (error || !result) return reject(new BadRequestException(error?.message || 'Upload failed'));
          resolve({
            url: result.secure_url,
            publicId: result.public_id,
            resourceType,
            width: result.width,
            height: result.height,
          });
        },
      );
      streamifier.createReadStream(file.buffer).pipe(uploadStream);
    });
  }

  // ── PUBLIC upload from an external URL ──
  // Re-hosts a pasted image URL through Cloudinary (same `cloudinary.uploader.upload(url,...)`
  // pattern already used by the admin Banner "create from URL" flow) instead of trusting/
  // linking the external URL directly — so every image this app serves is transformable
  // (responsive srcset, `f_auto`/`q_auto`) and doesn't silently break if the source ever
  // goes offline. Restricted to images only, matching `ImageUpload`'s scope.
  async uploadFromUrl(
    url: string,
    options?: { folder?: string; maxDimension?: number; timeoutMs?: number },
  ): Promise<{ url: string; publicId: string; resourceType: string; width?: number; height?: number }> {
    if (!/^https?:\/\//i.test(url)) throw new BadRequestException('Please enter a valid URL');
    // A direct video file link (mp4/webm/mov...) must be uploaded as a Cloudinary
    // "video" resource; forcing "image" made every video URL fail.
    const isVideo = /\.(mp4|webm|mov|m4v|ogv)$/i.test(url.split(/[?#]/)[0]);
    const resourceType = isVideo ? 'video' : 'image';
    const folder = options?.folder ?? (isVideo ? 'uploads/videos' : 'uploads/images');
    const transformation = !isVideo && options?.maxDimension
      ? [{ width: options.maxDimension, height: options.maxDimension, crop: 'limit' }, { quality: 'auto' }, { fetch_format: 'auto' }]
      : undefined;
    try {
      const result = await cloudinary.uploader.upload(url, {
        folder,
        resource_type: resourceType,
        ...(transformation ? { transformation } : {}),
        // A store move copies hundreds of images: one slow source site must not hold the run for a minute per image.
        ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {}),
      });
      return { url: result.secure_url, publicId: result.public_id, resourceType, width: result.width, height: result.height };
    } catch (err: any) {
      throw new BadRequestException(err?.message || `Could not load that ${resourceType} URL`);
    }
  }

  // ── PRIVATE upload (digital products, and other sensitive files e.g. KYC
  // documents — `folder` defaults to the original digital-products path so
  // every existing caller is unaffected) ──
  async uploadPrivateFile(
    file: Express.Multer.File,
    folder: string = 'private/digital-products',
  ): Promise<{ publicId: string; resourceType: string; fileName: string; fileSize: number; mimeType: string }> {
    const mimeType = this.getMimeTypeFromExtension(file.originalname) || file.mimetype;
    const resourceType = this.getResourceType(mimeType);
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder,
          resource_type: resourceType as any,
          type: 'private',
        },
        (error, result) => {
          if (error || !result) return reject(new BadRequestException(error?.message || 'Private upload failed'));
          resolve({
            publicId: result.public_id,
            resourceType,
            fileName: file.originalname,
            fileSize: file.size,
            mimeType,
          });
        },
      );
      streamifier.createReadStream(file.buffer).pipe(uploadStream);
    });
  }

  // ── SIGNED URL generate ──
  generateSignedUrl(publicId: string, resourceType: string = 'raw', expirySeconds: number = 3600, fileName?: string): string {
    const expiresAt = Math.floor(Date.now() / 1000) + expirySeconds;
    const safeFileName = fileName
      ? fileName.replace(/[^a-zA-Z0-9._-]/g, '_')
      : undefined;
    return cloudinary.url(publicId, {
      sign_url: true,
      secure: true,
      type: 'private',
      resource_type: resourceType as any,
      expires_at: expiresAt,
      flags: safeFileName ? `attachment:${safeFileName}` : 'attachment',
    });
  }

  /**
   * Deletes a PRIVATE asset (KYB documents). `deleteFile` above omits `type: 'private'`, so for a private asset Cloudinary answers
   * "not found" and deletes NOTHING (verified against the real account) — never use it for private files. Resolves when the asset is
   * gone ('ok') or was already gone ('not found'); anything else throws so the caller can retry.
   */
  async deletePrivateFile(publicId: string, resourceType: string): Promise<'ok' | 'not found'> {
    const r = await cloudinary.uploader.destroy(publicId, { resource_type: resourceType as any, type: 'private', invalidate: true });
    if (r?.result === 'ok' || r?.result === 'not found') return r.result;
    throw new Error(`Cloudinary refused to delete the private asset: ${r?.result ?? 'unknown'}`);
  }

  /**
   * A REALLY short-lived link to a private asset (KYB documents). Built with Cloudinary's signed *download API* URL: `expires_at` is part
   * of the signed request and enforced by Cloudinary (verified against the real account: HTTP 200 inside the window, 401 "Stale request"
   * after it). `generateSignedUrl` above does NOT do this — a `type:'private'` delivery URL ignores `expires_at` and never expires — so
   * never use that one for anything sensitive. `inline: true` serves the file for viewing, otherwise it downloads as `fileName`.
   * The returned URL must never be logged.
   */
  generateExpiringPrivateUrl(publicId: string, resourceType: string = 'raw', expirySeconds: number = 300, opts: { inline?: boolean; fileName?: string } = {}): string {
    const ttl = Math.min(Math.max(1, Math.floor(expirySeconds)), 300); // hard ceiling: 5 minutes
    const expires_at = Math.floor(Date.now() / 1000) + ttl;
    const attachment = opts.inline ? undefined : (opts.fileName ? opts.fileName.replace(/[^a-zA-Z0-9._-]/g, '_') : true);
    return cloudinary.utils.private_download_url(publicId, '', { resource_type: resourceType as any, type: 'private', expires_at, ...(attachment ? { attachment: attachment as any } : {}) });
  }

  // ── Private buffer download from Cloudinary (generic) ──
  async downloadPrivateFileBuffer(publicId: string, resourceType: string = 'raw'): Promise<Buffer> {
    const signedUrl = this.generateSignedUrl(publicId, resourceType, 300); // 5 min — sirf download ke liye
    const response = await fetch(signedUrl);
    if (!response.ok) throw new BadRequestException('Failed to download file from storage');
    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  // ── PDF buffer download from Cloudinary (private) ──
  async downloadPrivatePdfBuffer(publicId: string): Promise<Buffer> {
    return this.downloadPrivateFileBuffer(publicId, 'raw');
  }

  // ── PDF Stamping ──
  async stampPdf(publicId: string, userEmail: string, orderNumber: string): Promise<Buffer> {
    const pdfBuffer = await this.downloadPrivatePdfBuffer(publicId);

    const pdfDoc = await PDFDocument.load(pdfBuffer);
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const pages = pdfDoc.getPages();

    const stampText = `Licensed to: ${userEmail} | Order: ${orderNumber}`;

    for (const page of pages) {
      const { width, height } = page.getSize();

      // bottom stamp
      page.drawText(stampText, {
        x: 20,
        y: 15,
        size: 8,
        font,
        color: rgb(0.5, 0.5, 0.5),
        opacity: 0.6,
      });

      // diagonal watermark (center)
      page.drawText(userEmail, {
        x: width / 2 - 100,
        y: height / 2,
        size: 30,
        font,
        color: rgb(0.85, 0.85, 0.85),
        opacity: 0.15,
        rotate: { type: 'degrees' as any, angle: 45 },
      });
    }

    const stampedBytes = await pdfDoc.save();
    return Buffer.from(stampedBytes);
  }

  // ── Preview: signed, transformation-scoped URLs (never the original file) ──
  private signedTransformUrl(
    publicId: string,
    resourceType: string,
    transformation: any[],
    expirySeconds: number,
    extra: Record<string, any> = {},
  ): string {
    const expiresAt = Math.floor(Date.now() / 1000) + expirySeconds;
    return cloudinary.url(publicId, {
      resource_type: resourceType as any,
      type: 'private',
      sign_url: true,
      secure: true,
      expires_at: expiresAt,
      transformation,
      ...extra,
    });
  }

  private previewWatermarkOverlay(fontSize: number) {
    return {
      overlay: {
        font_family: 'Arial',
        font_size: fontSize,
        font_weight: 'bold',
        text: PREVIEW_WATERMARK_TEXT,
      },
      gravity: 'center',
      color: '#FFFFFF',
      opacity: 40,
    };
  }

  // ── Preview: lazily create a transform-capable shadow copy for raw-stored pdf/audio ──
  // Cloudinary can only rasterize PDF pages / trim clips on 'image'/'video' resource
  // types, but pdf/audio digital-product files are stored as 'raw' (see getResourceType
  // below — intentionally left unchanged so the paid download path never regresses).
  async ensurePreviewSourceAsset(
    publicId: string,
    originalResourceType: string,
    targetResourceType: 'image' | 'video',
  ): Promise<string> {
    if (originalResourceType === targetResourceType) return publicId;
    const buffer = await this.downloadPrivateFileBuffer(publicId, originalResourceType);
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        { folder: PREVIEW_SOURCE_FOLDER, resource_type: targetResourceType, type: 'private' },
        (error, result) => {
          if (error || !result) return reject(new BadRequestException(error?.message || 'Preview source preparation failed'));
          resolve(result.public_id);
        },
      );
      streamifier.createReadStream(buffer).pipe(uploadStream);
    });
  }

  generatePreviewImageUrl(publicId: string, expirySeconds: number = PREVIEW_URL_TTL_SECONDS): string {
    return this.signedTransformUrl(
      publicId,
      'image',
      [{ width: PREVIEW_IMAGE_MAX_WIDTH, crop: 'limit' }, this.previewWatermarkOverlay(48)],
      expirySeconds,
      { format: 'jpg' },
    );
  }

  generatePreviewPdfPageUrls(
    publicId: string,
    pageCount: number = PREVIEW_PDF_PAGE_COUNT,
    expirySeconds: number = PREVIEW_URL_TTL_SECONDS,
  ): string[] {
    return Array.from({ length: pageCount }, (_, i) =>
      this.signedTransformUrl(
        publicId,
        'image',
        [{ page: i + 1 }, { width: PREVIEW_IMAGE_MAX_WIDTH, crop: 'limit' }, this.previewWatermarkOverlay(48)],
        expirySeconds,
        { format: 'jpg' },
      ),
    );
  }

  generatePreviewVideoUrl(publicId: string, clipSeconds: number = PREVIEW_CLIP_SECONDS, expirySeconds: number = PREVIEW_URL_TTL_SECONDS): string {
    return this.signedTransformUrl(
      publicId,
      'video',
      [
        { start_offset: 0, end_offset: clipSeconds },
        { overlay: { font_family: 'Arial', font_size: 32, font_weight: 'bold', text: PREVIEW_WATERMARK_TEXT }, gravity: 'south_east', x: 20, y: 20, color: '#FFFFFF', opacity: 60 },
      ],
      expirySeconds,
    );
  }

  generatePreviewAudioUrl(publicId: string, clipSeconds: number = PREVIEW_CLIP_SECONDS, expirySeconds: number = PREVIEW_URL_TTL_SECONDS): string {
    // Cloudinary stores/transforms audio under resource_type 'video' — no separate 'audio' type.
    return this.signedTransformUrl(publicId, 'video', [{ start_offset: 0, end_offset: clipSeconds }], expirySeconds);
  }

  private getResourceType(mimetype: string): string {
    if (mimetype.startsWith('image/')) return 'image';
    if (mimetype.startsWith('video/')) return 'video';
    return 'raw';
  }

  resolveMimeType(fileName: string, fallback: string): string {
    return this.getMimeTypeFromExtension(fileName) ?? fallback;
  }

  private getMimeTypeFromExtension(fileName: string): string | null {
    const ext = fileName.split('.').pop()?.toLowerCase();
    const map: Record<string, string> = {
      pdf: 'application/pdf',
      epub: 'application/epub+zip',
      zip: 'application/zip',
      mp3: 'audio/mpeg',
      mp4: 'video/mp4',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      svg: 'image/svg+xml',
      doc: 'application/msword',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xls: 'application/vnd.ms-excel',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ppt: 'application/vnd.ms-powerpoint',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      txt: 'text/plain',
      csv: 'text/csv',
    };
    return ext ? (map[ext] ?? null) : null;
  }
}

/**
 * G5.8: the dev upload stub runs ONLY when NODE_ENV is exactly `development` or `test` AND DEV_UPLOAD_STUB is exactly `true`. Fail-closed: a
 * missing, misspelt or differently-cased NODE_ENV (`Production`, `prod`, ` production`, unset) keeps real uploads, so production can never
 * hand out placeholder URLs even if the variable is set there by mistake.
 */
export function devUploadStubActive(env: NodeJS.ProcessEnv): boolean {
  return env.DEV_UPLOAD_STUB === 'true' && (env.NODE_ENV === 'development' || env.NODE_ENV === 'test');
}
