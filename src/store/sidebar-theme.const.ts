/**
 * Seller dashboard sidebar colour themes. The colours themselves live in the
 * web app (`solvexo-web/src/components/layouts/sidebarThemes.ts`); the API only
 * stores WHICH preset a store picked (or the 2 custom colours) and validates it.
 * Keep the ids equal to the web list.
 */
export const SIDEBAR_THEME_PRESETS = [
  'carbon', 'midnight', 'forest', 'plum', 'ocean', 'wine', 'graphite',
  'light', 'sand', 'mint', 'sky', 'rose', 'lavender',
  'sunset', 'indigo',
  'custom',
] as const;

export type SidebarThemePreset = (typeof SIDEBAR_THEME_PRESETS)[number];

export interface StoredSidebarTheme {
  preset: SidebarThemePreset;
  /** Only for `custom`: sidebar background (#rrggbb). */
  bg?: string;
  /** Only for `custom`: accent (#rrggbb). */
  accent?: string;
}

export const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
