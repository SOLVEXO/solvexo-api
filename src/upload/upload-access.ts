import { ForbiddenException } from '@nestjs/common';

/** What a buyer account may put on the platform's file storage: review photos/videos and a profile picture. */
export const BUYER_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

type Uploader = { role?: string | null; isGuest?: boolean } | undefined;
const STAFF_ROLES = new Set(['seller', 'staff', 'admin']);

/** Guests are anyone on the internet with a free token, so they upload nothing; buyers only small photos and videos. */
export function assertMayUploadFile(user: Uploader, file: { mimetype?: string; size?: number }): void {
  if (STAFF_ROLES.has(user?.role ?? '')) return;
  if (user?.role !== 'user' || user.isGuest) throw new ForbiddenException('Sign in to upload files');
  if (!/^(image|video)\//i.test(file.mimetype ?? '')) throw new ForbiddenException('Only photos and videos can be uploaded here');
  if ((file.size ?? 0) > BUYER_UPLOAD_MAX_BYTES) throw new ForbiddenException('That file is too large (max 25 MB)');
}

/** Multer filter wrapper: a guest is turned away before the file is read into memory. */
export function refuseGuestUpload<F>(next: (req: any, file: F, cb: (error: Error | null, accept: boolean) => void) => void) {
  return (req: any, file: F, cb: (error: Error | null, accept: boolean) => void) => {
    if (req?.user?.isGuest) return cb(new ForbiddenException('Sign in to upload files'), false);
    next(req, file, cb);
  };
}

/** Re-hosting an arbitrary web address is a seller tool only. */
export function assertMayUploadFromUrl(user: Uploader): void {
  if (!STAFF_ROLES.has(user?.role ?? '')) throw new ForbiddenException('Upload the file itself instead of a web address');
}
