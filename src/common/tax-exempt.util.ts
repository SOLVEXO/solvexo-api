/**
 * Shopify "Customer is tax exempt": the stores (of these) that marked this signed-in customer exempt.
 * Matched by account only, never by a typed email, so a stranger cannot claim someone else's exemption.
 */
export async function taxExemptStoreIds(metaModel: any, userId: string | null | undefined, storeIds: string[]): Promise<Set<string>> {
  if (!metaModel || !userId || !storeIds.length) return new Set();
  const rows: any[] = await metaModel.find({ userId: String(userId), storeId: { $in: storeIds }, taxExempt: true }).select('storeId').lean();
  return new Set(rows.map((r) => String(r.storeId)));
}
