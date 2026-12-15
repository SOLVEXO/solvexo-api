/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { assertFileSignature } from '../../upload/upload-file-validation';

/** A photo or document a customer attaches to a booking form (a report, a design, a reference picture). */
export const INTAKE_MAX_BYTES = 5 * 1024 * 1024;
export const INTAKE_MAX_FILES = 3;
const MIME = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const EXT = ['jpg', 'jpeg', 'png', 'webp', 'pdf'];

export const intakeFolder = (storeId: string) => `private/booking-intake/${storeId}`;
export const isOwnIntakeId = (storeId: string, id: unknown) => typeof id === 'string' && id.startsWith(`${intakeFolder(storeId)}/`) && id.length < 200 && !id.includes('..');

/** Throws unless the file is a small JPG / PNG / WebP / PDF whose bytes really are that type. */
export function assertIntakeFile(file: Express.Multer.File | undefined): void {
  if (!file) throw new BadRequestException('Choose a file to upload.');
  const ext = String(file.originalname ?? '').split('.').pop()?.toLowerCase() ?? '';
  if (!MIME.includes(file.mimetype) || !EXT.includes(ext)) throw new BadRequestException('Attach a JPG, PNG, WebP or PDF file.');
  if (file.size > INTAKE_MAX_BYTES) throw new BadRequestException('The file is larger than 5 MB.');
  assertFileSignature(file);
}

export interface IntakeFileRef { id: string; name: string; t: 'image' | 'raw' }

/** The customer's answer to a file question: a JSON list of files this store's own upload returned. Anything else is refused. */
export function normalizeIntakeAnswer(storeId: string, raw: unknown): IntakeFileRef[] {
  let list: unknown;
  try { list = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { throw new BadRequestException('The attached file is not valid. Upload it again.'); }
  if (!Array.isArray(list)) throw new BadRequestException('The attached file is not valid. Upload it again.');
  if (list.length > INTAKE_MAX_FILES) throw new BadRequestException(`You can attach up to ${INTAKE_MAX_FILES} files.`);
  return list.map((f: any) => {
    if (!isOwnIntakeId(storeId, f?.id)) throw new BadRequestException('The attached file is not valid. Upload it again.');
    return { id: String(f.id), name: String(f?.name ?? 'file').replace(/[^\w.\- ()]/g, '_').slice(0, 80), t: f?.t === 'image' ? 'image' : 'raw' } as IntakeFileRef;
  });
}
