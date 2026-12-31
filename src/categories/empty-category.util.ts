/**
 * A store category with no live product in it (or in anything under it) is an empty page: it is left out of the sitemap,
 * marked "noindex" and reported by the SEO audit. It returns to search results as soon as a product is filed in it.
 */
export interface CategoryNode {
  _id: unknown;
  parentId?: string | null;
}

interface ProductLookup {
  find: (filter: any) => { select: (s: string) => { lean: () => Promise<any[]> } };
}

/** Pure part: ids of the categories with no product in their own subtree. */
export function pickEmptyCategoryIds(
  categories: CategoryNode[],
  usedIds: Set<string>,
): Set<string> {
  const parentOf = new Map(
    categories.map((c) => [String(c._id), c.parentId ? String(c.parentId) : null]),
  );
  const filled = new Set<string>();
  for (const id of usedIds) {
    // Walk up: a product in a sub-category also fills every category above it.
    let current: string | null = id;
    while (current && !filled.has(current)) {
      filled.add(current);
      current = parentOf.get(current) ?? null;
    }
  }
  return new Set([...parentOf.keys()].filter((id) => !filled.has(id)));
}

export async function emptyCategoryIds(
  productModel: ProductLookup,
  storeId: string,
  categories: CategoryNode[],
): Promise<Set<string>> {
  if (!categories.length) return new Set();
  const products = await productModel
    .find({ storeId, isDelete: false, status: 'active' })
    .select('categoryId subCategoryId')
    .lean();
  const used = new Set<string>();
  for (const p of products) {
    if (p.categoryId) used.add(String(p.categoryId));
    if (p.subCategoryId) used.add(String(p.subCategoryId));
  }
  return pickEmptyCategoryIds(categories, used);
}
