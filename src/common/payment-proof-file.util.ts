/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { assertFileSignature } from '../upload/upload-file-validation';

/** A payment receipt (bank transfer screenshot or PDF) a customer uploads for the seller to check. */
export const PROOF_MAX_BYTES = 10 * 1024 * 1024;
const PROOF_MIME = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const PROOF_EXT = ['jpg', 'jpeg', 'png', 'webp', 'pdf'];

/** Throws a readable 400 unless the file is a JPG, PNG, WebP or PDF under 10 MB whose bytes really are that type. */
export function assertPaymentProofFile(file: { originalname?: string; mimetype?: string; size?: number; buffer?: Buffer } | undefined | null): void {
  if (!file) throw new BadRequestException('Add a receipt image or PDF');
  const ext = String(file.originalname ?? '').split('.').pop()?.toLowerCase() ?? '';
  if (!PROOF_MIME.includes(String(file.mimetype)) || !PROOF_EXT.includes(ext)) throw new BadRequestException('The receipt must be a JPG, PNG, WebP or PDF file');
  if (Number(file.size) > PROOF_MAX_BYTES) throw new BadRequestException('The receipt is larger than 10 MB');
  assertFileSignature(file as any); // the bytes must really be that type
}
