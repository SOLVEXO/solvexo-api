/**
 * A category is public only when it AND every category above it is active and not deleted. Hiding a parent category
 * (status "inactive") must hide everything under it too: its sub-categories must not stay reachable by address, in the
 * sitemap or in search results.
 */
const MAX_DEPTH = 12;

interface CategoryRow { _id: unknown; parentId?: string | null; status?: string; isDelete?: boolean }
interface CategoryLookup {
  findById: (id: string) => { select: (s: string) => { lean: () => Promise<any> } };
  find: (filter: any) => { select: (s: string) => { lean: () => Promise<any[]> } };
}

const isLive = (row: CategoryRow | null | undefined) => !!row && !row.isDelete && (row.status ?? 'active') === 'active';

/** Is this one category, with all its ancestors, visible to the public? (Walks up the parents; a loop counts as hidden.) */
export async function isCategoryPubliclyVisible(model: CategoryLookup, category: CategoryRow): Promise<boolean> {
  if (!isLive(category)) return false;
  const seen = new Set<string>([String(category._id)]);
  let parentId = category.parentId ? String(category.parentId) : null;
  for (let depth = 0; parentId && depth < MAX_DEPTH; depth++) {
    if (seen.has(parentId)) return false;
    seen.add(parentId);
    let parent: CategoryRow | null = null;
    try { parent = await model.findById(parentId).select('parentId status isDelete').lean(); } catch { parent = null; }
    if (!isLive(parent)) return false;
    parentId = parent?.parentId ? String(parent.parentId) : null;
  }
  return !parentId;
}

/** Ids of every category in the given scope that is hidden by itself or by an ancestor (for filtering sitemaps in one pass). */
export async function hiddenCategoryIds(model: CategoryLookup, scope: Record<string, unknown>): Promise<Set<string>> {
  const rows = await model.find({ ...scope }).select('parentId status isDelete').lean();
  const byId = new Map<string, CategoryRow>(rows.map((r) => [String(r._id), r]));
  const hidden = new Set<string>();
  const verdict = new Map<string, boolean>(); // id -> hidden?

  const hiddenOf = (id: string, trail: Set<string>): boolean => {
    if (verdict.has(id)) return verdict.get(id)!;
    const row = byId.get(id);
    let result: boolean;
    if (!row || !isLive(row)) result = true;
    else if (trail.has(id) || trail.size > MAX_DEPTH) result = true;
    else if (!row.parentId || !byId.has(String(row.parentId))) result = false; // a parent outside this scope (or gone) is not a reason to hide
    else { trail.add(id); result = hiddenOf(String(row.parentId), trail); }
    verdict.set(id, result);
    return result;
  };

  for (const id of byId.keys()) if (hiddenOf(id, new Set())) hidden.add(id);
  return hidden;
}
