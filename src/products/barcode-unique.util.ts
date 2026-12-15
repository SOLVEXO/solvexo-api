import { ConflictException } from '@nestjs/common';

/**
 * P2 — one barcode = one live variant per store (partial unique index `storeId_1_barcode_1_unique_live`). Every write path that can set a
 * variant barcode (dashboard product create, variant add / edit, CSV imports that call them) uses these two helpers so a clash is always a
 * clear 409 BARCODE_TAKEN naming the other item — never a raw 500. UNIQUENESS ONLY: no check-digit rule here (the dashboard accepts any code).
 */
type Models = { productVariantModel: any; productModel: any };

const takenError = async (m: Models, hit: any, barcode: string) => {
  const prod: any = hit?.productId ? await m.productModel.findById(hit.productId).select('name').lean() : null;
  const name = prod?.name ?? null;
  return new ConflictException({
    statusCode: 409,
    code: 'BARCODE_TAKEN',
    message: `${barcode ? `Barcode ${barcode}` : 'That barcode'} is already used by ${name ?? 'another product'}${hit?.sku ? ` (${hit.sku})` : ''} in this store.`,
    usedBy: { variantId: hit?._id ? String(hit._id) : null, sku: hit?.sku ?? null, product: name },
  });
};

/** Up-front check (cheap, indexed): the codes must be free in the store and distinct from each other. `except*` let an edit keep its own code. */
export async function assertBarcodesFreeInStore(m: Models, storeId: string, codes: Array<string | null | undefined>, except: { productId?: string; variantId?: string } = {}): Promise<void> {
  const list = codes.filter((c): c is string => typeof c === 'string' && c !== '');
  const dup = list.find((c, i) => list.indexOf(c) !== i);
  if (dup) throw new ConflictException({ statusCode: 409, code: 'BARCODE_TAKEN', message: `Barcode ${dup} is used by more than one variant in this request — every variant needs its own.`, usedBy: null });
  for (const barcode of list) {
    const filter: any = { storeId, barcode, isDelete: false };
    if (except.productId) filter.productId = { $ne: except.productId };
    if (except.variantId) filter._id = { $ne: except.variantId };
    const hit: any = await m.productVariantModel.findOne(filter).select('sku productId').lean();
    if (hit) throw await takenError(m, hit, barcode);
  }
}

export const isBarcodeDuplicate = (err: any): boolean =>
  err?.code === 11000 && (Object.keys(err?.keyPattern ?? {}).includes('barcode') || String(err?.message ?? '').includes('storeId_1_barcode_1_unique_live'));

/** A duplicate-key error on the barcode index (a concurrent write won the race) → BARCODE_TAKEN with the other item's name / SKU; null when it is not that index. */
export async function barcodeConflictFromDuplicate(m: Models, err: any): Promise<ConflictException | null> {
  if (!isBarcodeDuplicate(err)) return null;
  // keyValue is not always carried through a transaction's error wrapper: fall back to the message ("dup key: { storeId: "..", barcode: ".." }")
  const kv = err?.keyValue ?? err?.errorResponse?.keyValue ?? {};
  const fromMsg = (k: string) => String(err?.message ?? '').match(new RegExp(`${k}: "((?:[^"\\\\]|\\\\.)*)"`))?.[1];
  const barcode = typeof kv.barcode === 'string' ? kv.barcode : fromMsg('barcode') ?? '';
  if (!kv.storeId && fromMsg('storeId')) kv.storeId = fromMsg('storeId');
  let hit: any = null;
  if (barcode) {
    try { hit = await m.productVariantModel.findOne({ ...(kv.storeId ? { storeId: kv.storeId } : {}), barcode, isDelete: false }).select('sku productId').lean(); } catch { /* best effort: the 409 is the point */ }
  }
  return takenError(m, hit, barcode);
}
