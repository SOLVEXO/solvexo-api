import { BadRequestException } from '@nestjs/common';

export const MAX_URL_HANDLE_LENGTH = 80;

/**
 * Cleans a URL handle a seller typed ("Blue Running Shoes!" -> "blue-running-shoes"): lower case, letters, numbers and hyphens only,
 * no doubled or edge hyphens. Throws a plain-language error when nothing usable is left (e.g. only symbols or non-Latin letters).
 */
export function normalizeUrlHandle(input: unknown): string {
  const handle = String(input ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!handle) throw new BadRequestException('Write a URL handle using letters, numbers and hyphens, for example blue-running-shoes.');
  if (handle.length > MAX_URL_HANDLE_LENGTH) throw new BadRequestException(`The URL handle is too long (the limit is ${MAX_URL_HANDLE_LENGTH} characters).`);
  return handle;
}

/**
 * After a URL handle changes, the old address keeps working: a 301 from the old path to the new one, earlier redirects that ended at
 * the old path now point straight at the new one (no chains), and a redirect from the new path (from an earlier rename back) is removed
 * so there is never a loop. Best effort: it never fails the rename itself.
 */
export async function recordHandleRedirect(
  seoRedirectModel: { deleteOne: Function; updateOne: Function; updateMany: Function },
  storeId: string,
  pathPrefix: '/product' | '/collections',
  oldHandle: string | null | undefined,
  newHandle: string,
): Promise<void> {
  if (!oldHandle || !newHandle || oldHandle === newHandle) return;
  try {
    const from = `${pathPrefix}/${oldHandle}`;
    const to = `${pathPrefix}/${newHandle}`;
    await seoRedirectModel.deleteOne({ storeId, source: to });
    await seoRedirectModel.updateOne(
      { storeId, source: from },
      { $set: { destination: to, statusCode: 301, isActive: true, isDelete: false } },
      { upsert: true },
    );
    await seoRedirectModel.updateMany({ storeId, destination: from }, { $set: { destination: to } });
  } catch {
    /* a failed redirect must never fail the rename */
  }
}
