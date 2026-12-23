/**
 * One source of truth for photos (Shopify rule): a variant's photo is always one of the product's own photos.
 *  - a variant with no options (the hidden "default" variant of a simple product) never carries photos of its own,
 *  - a photo a variant is linked to but the product gallery lacks is added to the gallery,
 *  - when a photo leaves the gallery it is unlinked from every variant.
 */
type VariantLike = { options?: { name?: string; value?: string }[] | null; images?: string[] | null };

export const hasVariantOptions = (v: VariantLike | null | undefined): boolean => Array.isArray(v?.options) && v!.options!.length > 0;

/** Returns the gallery (variant photos appended when missing) and the cleaned photo list of every variant, in the same order. */
export function reconcileVariantImages(productImages: string[], variants: VariantLike[]): { images: string[]; variantImages: string[][] } {
  const images = [...productImages];
  const have = new Set(images);
  const variantImages = variants.map((v) => {
    if (!hasVariantOptions(v)) return [];
    const own = (v.images ?? []).filter(Boolean);
    for (const url of own) if (!have.has(url)) { have.add(url); images.push(url); }
    return own;
  });
  return { images, variantImages };
}

/** Photos that were in the old gallery and are no longer in the new one. */
export function removedImages(before: string[], after: string[]): string[] {
  const keep = new Set(after);
  return before.filter((u) => !keep.has(u));
}
