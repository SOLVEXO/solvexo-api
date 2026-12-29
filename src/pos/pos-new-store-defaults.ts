/* eslint-disable prettier/prettier */
/**
 * Defaults that apply ONLY to stores created from now on. The read-time default (SECURITY_DEFAULTS.lockOnBackground = false) is
 * unchanged, so every existing store — with or without a POS settings row — keeps reading false. A new store gets its POS settings
 * row created here with the value saved explicitly; `$setOnInsert` means a row/value that already exists is never overwritten.
 * Best effort: if it fails the store simply keeps the old default (false) — store creation must never fail because of it.
 */
export async function seedNewStorePosDefaults(repos: any, storeId: string): Promise<void> {
  try {
    await repos?.posSettingsModel?.updateOne({ storeId: String(storeId) }, { $setOnInsert: { storeId: String(storeId), 'securityPrefs.lockOnBackground': true } }, { upsert: true });
  } catch { /* keep the old default */ }
}
