/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { Translation, TranslationSchema } from '@/common/schemas/translation.schema';

export type MenuDocument = HydratedDocument<Menu>;

// Same 6 link types `nav_link`/`footer_column` blocks already validate
// against (`LINK_TYPES` in `section-settings.validator.ts`) — a menu item
// is the exact same link-target shape, just living in its own reusable,
// named entity instead of being embedded one-off inside a Header/Footer
// block. Kept in sync by hand since this is a different schema file.
export const MENU_LINK_TYPES = ['home', 'page', 'blog', 'search', 'external', 'category', 'collection', 'product', 'cart', 'account', 'faqs', 'bookings', 'email', 'phone', 'document', 'none'] as const;
export type MenuLinkType = (typeof MENU_LINK_TYPES)[number];

// How a TOP-LEVEL item's children are presented by the storefront theme:
// a compact `dropdown` list or a full-width `mega` panel (columns, optional
// images). Each theme renders both in its own visual language.
export const MENU_STYLES = ['dropdown', 'mega'] as const;
export type MenuStyle = (typeof MENU_STYLES)[number];

@Schema({ _id: false })
export class MenuItemChild {
  @Prop({ required: true }) id: string;
  @Prop({ required: true }) label: string;
  // Translations for the label. Map of locale -> string.
  @Prop({ type: Map, of: String, default: {} })
  labelTranslations: Map<string, string>;
  @Prop({ type: String, enum: MENU_LINK_TYPES, required: true }) linkType: MenuLinkType;
  @Prop({ type: String, default: null }) pageSlug: string | null;
  @Prop({ type: String, default: null }) url: string | null;
  @Prop({ type: String, default: null }) categoryId: string | null;
  @Prop({ type: String, default: null }) collectionId: string | null;
  @Prop({ type: String, default: null }) productId: string | null;
  /** `bookings` links: one appointment service (null = the page with every service). */
  @Prop({ type: String, default: null }) serviceId: string | null;
  @Prop({ type: Boolean, default: false }) highlight: boolean;
  @Prop({ type: Boolean, default: false }) newTab: boolean;
  /** Optional mega-panel tile image (the storefront falls back to the linked category/collection image). */
  @Prop({ type: String, default: null }) imageUrl: string | null;
  /** Small tag next to the label ("New", "Sale"), and its colour (empty = the theme's accent). */
  @Prop({ type: String, default: '' }) badge: string;
  @Prop({ type: String, default: '' }) badgeColor: string;
  /** A column of the mega panel can fill itself from the catalog (collections, brands, categories) instead of its own links. */
  @Prop({ type: String, default: 'none' }) megaSource: string;
  /** No-code Style of this link (colour, size, spacing...). */
  @Prop({ type: Object, default: null }) style: Record<string, any> | null;
  /** Show-when rules (see `assertShowWhenRules`): who sees this item, and when. */
  @Prop({ type: String, default: 'all' }) showTo: string;
  @Prop({ type: String, default: '' }) showFrom: string;
  @Prop({ type: String, default: '' }) showUntil: string;
  @Prop({ type: String, default: '' }) showCountries: string;
  @Prop({ type: String, default: '' }) hideCountries: string;
  @Prop({ type: String, default: '' }) showLanguages: string;
  @Prop({ type: [Object], default: [] }) children: MenuItemChild[];
}
export const MenuItemChildSchema = SchemaFactory.createForClass(MenuItemChild);
MenuItemChildSchema.add({ children: { type: [MenuItemChildSchema], default: [] } });
MenuItemChildSchema.add({ labelTranslations: { type: Map, of: String, default: {} } });

// Three levels are represented as MenuItem -> MenuItemChild -> MenuItemChild;
// service validation caps the depth so nested schemas cannot grow unbounded.
@Schema({ _id: false })
export class MenuItem {
  @Prop({ required: true }) id: string;
  @Prop({ required: true }) label: string;
  // Translations for the label. Map of locale -> string.
  @Prop({ type: Map, of: String, default: {} })
  labelTranslations: Map<string, string>;
  @Prop({ type: String, enum: MENU_LINK_TYPES, required: true }) linkType: MenuLinkType;
  @Prop({ type: String, default: null }) pageSlug: string | null;
  @Prop({ type: String, default: null }) url: string | null;
  @Prop({ type: String, default: null }) categoryId: string | null;
  @Prop({ type: String, default: null }) collectionId: string | null;
  @Prop({ type: String, default: null }) productId: string | null;
  /** `bookings` links: one appointment service (null = the page with every service). */
  @Prop({ type: String, default: null }) serviceId: string | null;
  @Prop({ type: Boolean, default: false }) highlight: boolean;
  @Prop({ type: Boolean, default: false }) newTab: boolean;
  @Prop({ type: String, enum: MENU_STYLES, default: 'dropdown' }) menuStyle: MenuStyle;
  @Prop({ type: String, default: null }) imageUrl: string | null;
  /** Small tag next to the label ("New", "Sale"), and its colour (empty = the theme's accent). */
  @Prop({ type: String, default: '' }) badge: string;
  @Prop({ type: String, default: '' }) badgeColor: string;
  /** No-code Style of this link (colour, size, spacing...). */
  @Prop({ type: Object, default: null }) style: Record<string, any> | null;
  /** Show-when rules (see `assertShowWhenRules`): who sees this item, and when. */
  @Prop({ type: String, default: 'all' }) showTo: string;
  @Prop({ type: String, default: '' }) showFrom: string;
  @Prop({ type: String, default: '' }) showUntil: string;
  @Prop({ type: String, default: '' }) showCountries: string;
  @Prop({ type: String, default: '' }) hideCountries: string;
  @Prop({ type: String, default: '' }) showLanguages: string;
  /** Top level only: how many columns the mega panel uses (0 = the theme's own setting). */
  @Prop({ type: Number, default: 0 }) megaColumns: number;
  /** Top level only: 'columns' (balanced) or 'az' (letter groups). */
  @Prop({ type: String, default: 'default' }) megaLayout: string;
  /** Top level only: 'none' = the seller's own children; otherwise the panel is filled from the catalog. */
  @Prop({ type: String, default: 'none' }) megaSource: string;
  /** Top level only: panel max height in px (0 = the theme's own). */
  @Prop({ type: Number, default: 0 }) megaMaxHeight: number;
  /** Top level only: panel width in px (0 = the theme's own). */
  @Prop({ type: Number, default: 0 }) megaWidth: number;
  @Prop({ type: String, default: 'auto' }) megaPromoSide: string;
  @Prop({ type: String, default: '' }) megaHeading: string;
  @Prop({ type: String, default: '' }) megaFooterLabel: string;
  @Prop({ type: Object, default: null }) megaFooterLink: Record<string, any> | null;
  /** Top level only: a "View all" link at the end of the panel. */
  @Prop({ type: Boolean, default: false }) megaViewAll: boolean;
  /** Top level only: the panel's own look (#RRGGBB, empty = the theme's own) and corner radius in px. */
  @Prop({ type: String, default: '' }) megaPanelBg: string;
  @Prop({ type: String, default: '' }) megaPanelBorder: string;
  @Prop({ type: String, default: '' }) megaPanelText: string;
  @Prop({ type: Number, default: 0 }) megaPanelRadius: number;
  /** Top level only: up to 4 promo cards shown beside the columns (picture, title, text, button). */
  @Prop({ type: [Object], default: [] }) megaPromos: Record<string, any>[];
  @Prop({ type: [MenuItemChildSchema], default: [] }) children: MenuItemChild[];
}
export const MenuItemSchema = SchemaFactory.createForClass(MenuItem);
MenuItemSchema.add({ labelTranslations: { type: Map, of: String, default: {} } });

/**
 * A store-level, standalone, reusable menu — the real gap this closes: nav
 * links previously lived only embedded one-off inside `StorefrontHeader`/
 * `StorefrontFooter` blocks, so a seller couldn't build a menu once and
 * reuse or reference it, and there was no menu concept independent of
 * "the Header's own blocks." Genuinely mirrors Shopify's Content → Menus.
 *
 * Header attachment (see `StorefrontHeader.menuId` on `store-theme.schema.ts`)
 * was the first consumer: when a menu is attached, the storefront renders
 * ITS items instead of the Header's own inline `nav_link` blocks — resolved
 * at read time in `StoreThemeService.resolveHeaderMenu` into the exact same
 * `Block` shape the renderer already knows how to draw, so zero changes were
 * needed in either theme's Navbar component. Footer attachment
 * (`StorefrontFooter.menuId`, `StoreThemeService.resolveFooterMenu`) follows
 * the same idea but its own mapping, since footer blocks mix
 * `footer_column`/`social_link`/`copyright_text`, not just links: the
 * resolved menu becomes one synthetic `footer_column` block instead of
 * wholesale replacing `blocks`.
 */
@Schema({ timestamps: true })
export class Menu {
  _id: string;

  @Prop({ required: true, index: true })
  storeId: string;

  @Prop({ required: true })
  name: string;

  @Prop({ type: [MenuItemSchema], default: [] })
  items: MenuItem[];

  // Translations for multi-language support. Map of locale -> Translation.
  @Prop({ type: Map, of: TranslationSchema, default: {} })
  translations: Map<string, Translation>;

  createdAt?: Date;
  updatedAt?: Date;
}

export const MenuSchema = SchemaFactory.createForClass(Menu);
MenuSchema.index({ storeId: 1, name: 1 });
