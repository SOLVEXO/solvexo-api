/**
 * Digital "versions": a variant of a digital product may deliver only some of the product's files
 * (`ProductVariant.digitalFileIndexes`). Empty / missing = every file (all older products, and a product without versions).
 *
 * A scope is `number[]` (the allowed file indexes) or `null` (all files). File indexes are never reordered
 * (see normalizeDigital), so an index keeps pointing at the same file for ever.
 */
export interface VariantReader { findOne(filter: any): { select(fields: string): { lean(): Promise<any> } } }

/** The scope of ONE variant. Reads deleted variants too: an old buyer keeps what they bought. */
export async function variantFileScope(variantModel: VariantReader, variantId: string | null | undefined): Promise<number[] | null> {
  if (!variantId) return null;
  const v = await variantModel.findOne({ _id: variantId }).select('digitalFileIndexes').lean();
  const idx = v?.digitalFileIndexes;
  return Array.isArray(idx) && idx.length ? idx.map(Number).filter((n: number) => Number.isInteger(n) && n >= 0) : null;
}

/** Union of several scopes: one "all files" scope makes the union "all files". */
export function unionScopes(scopes: (number[] | null)[]): number[] | null {
  if (!scopes.length || scopes.some((s) => s === null)) return null;
  return [...new Set((scopes as number[][]).flat())].sort((a, b) => a - b);
}

export const fileInScope = (scope: number[] | null, fileIndex: number): boolean => scope === null || scope.includes(fileIndex);

/** What a buyer of these order lines (all for ONE product) may download. A line without a variant counts as "all files". */
export async function scopeForOrderLines(variantModel: VariantReader, lines: { variantId?: string | null }[]): Promise<number[] | null> {
  const scopes: (number[] | null)[] = [];
  for (const l of lines) scopes.push(await variantFileScope(variantModel, l.variantId));
  return unionScopes(scopes);
}
