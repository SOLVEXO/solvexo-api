import { BadRequestException } from '@nestjs/common';
import { validateBlockStyle } from '../common/store-content/section-settings.validator';

/**
 * Popups & Banners ("campaigns"): ONE data model for every kind (notice banner, top bar, popup, slide-in, drawer, full screen,
 * sticky bar, floating button, age gate). Content = free blocks, container = `design`, when/who = `rules`.
 * Everything is allow-listed here (types, keys, ranges, colours, links): the storefront renders what passes this file and nothing else.
 * Keep the block types, prop names and ranges in step with web `features/storefront/campaigns/campaignTypes.ts`.
 * The only limits are safety caps (blocks per campaign, payload size), never product limits.
 */

export const CAMPAIGN_KINDS = ['notice_banner', 'top_bar', 'popup', 'slide_in', 'side_drawer', 'fullscreen', 'sticky_bar', 'floating_button', 'age_gate'] as const;
export const CAMPAIGN_STATUSES = ['draft', 'live', 'paused'] as const;
export const CAMPAIGN_BLOCK_TYPES = ['heading', 'text', 'button', 'image', 'video', 'icon', 'illustration', 'badge', 'countdown', 'coupon', 'email_form', 'float_card', 'shape', 'divider', 'spacer'] as const;

/** Safety caps only (browser + 1 MB request body). */
export const MAX_BLOCKS_PER_CAMPAIGN = 400;
export const MAX_CAMPAIGNS_PER_STORE = 1000;

const bad = (path: string, why: string): never => { throw new BadRequestException(`${path} ${why}`); };

type Check = (v: unknown, path: string) => unknown;
const str = (max: number): Check => (v, p) => { if (typeof v !== 'string' || v.length > max) bad(p, `must be text up to ${max} characters`); return v; };
const num = (lo: number, hi: number): Check => (v, p) => { if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) bad(p, `must be a number from ${lo} to ${hi}`); return v; };
const bool: Check = (v, p) => { if (typeof v !== 'boolean') bad(p, 'must be true or false'); return v; };
const en = (list: readonly string[]): Check => (v, p) => { if (typeof v !== 'string' || !list.includes(v)) bad(p, `must be one of: ${list.join(', ')}`); return v; };
const COLOR_TOKENS = ['@primary', '@bg', '@text', '@accent', '@white', '@black', 'transparent'];
const col: Check = (v, p) => {
  if (typeof v !== 'string' || !(COLOR_TOKENS.includes(v) || /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(v))) bad(p, 'must be a colour like #112233 or a theme colour');
  return v;
};
/** Photo / video address: https only. */
const media: Check = (v, p) => { if (v === '' || (typeof v === 'string' && v.length <= 2000 && /^https:\/\/[^\s"'<>]+$/i.test(v))) return v; return bad(p, 'must be an https link'); };
/** Click target: https, an in-store path, an anchor, mail or phone. Never script or data links. */
const link: Check = (v, p) => {
  if (v === '') return v;
  if (typeof v === 'string' && v.length <= 2000 && !/[\s"'<>]/.test(v) && (/^https:\/\//i.test(v) || /^\/(?!\/)/.test(v) || /^#/.test(v) || /^mailto:[^\s]+$/i.test(v) || /^tel:\+?[0-9()-]+$/i.test(v))) return v;
  return bad(p, 'must be an https link, a store path like /collections/sale, mailto: or tel:');
};
const name = (max = 40): Check => (v, p) => { if (typeof v !== 'string' || v.length > max || !/^[a-z0-9_-]*$/i.test(v)) bad(p, 'is not a valid name'); return v; };
const isoDate: Check = (v, p) => { if (v === '' || v === null) return v; if (typeof v !== 'string' || Number.isNaN(Date.parse(v)) || v.length > 40) bad(p, 'must be a date'); return v; };

export const ICON_NAMES = ['truck', 'box', 'gift', 'tag', 'star', 'clock', 'pin', 'bag', 'heart', 'shield', 'percent', 'phone', 'whatsapp', 'mail', 'fire', 'sparkles', 'check', 'bell', 'calendar', 'megaphone', 'moon', 'cake', 'credit-card', 'refresh', 'globe', 'leaf', 'zap', 'crown', 'info', 'alert', 'user', 'map', 'camera', 'music', 'coffee', 'sun', 'snowflake', 'flag', 'thumbs-up', 'wallet'] as const;
export const ILLUSTRATION_NAMES = ['parcel', 'truck', 'gift', 'bag', 'pin', 'megaphone', 'tag', 'calendar', 'moon', 'sparkle-burst', 'mail', 'shield'] as const;
const icon: Check = en(ICON_NAMES as unknown as string[]);

const TEXT_COMMON: Record<string, Check> = {
  color: col, size: num(8, 160), weight: num(100, 900), align: en(['left', 'center', 'right']), italic: bool, underline: bool, uppercase: bool,
  letterSpacing: num(-5, 30), lineHeight: num(0.8, 3), font: en(['theme', 'serif', 'mono', 'rounded']), opacity: num(0, 100),
};
const RATIO = en(['auto', '1:1', '4:3', '16:9', '3:4', '2:3', '21:9']);

const BLOCK_PROPS: Record<(typeof CAMPAIGN_BLOCK_TYPES)[number], Record<string, Check>> = {
  heading: { text: str(400), level: en(['h1', 'h2', 'h3', 'h4']), ...TEXT_COMMON },
  text: { text: str(4000), ...TEXT_COMMON },
  button: {
    label: str(80), action: en(['link', 'close', 'copy', 'dismiss']), href: link, newTab: bool, copyText: str(80), variant: en(['solid', 'outline', 'ghost', 'link']),
    size: en(['sm', 'md', 'lg']), full: bool, bg: col, color: col, borderColor: col, radius: num(0, 999), icon: en(['', ...ICON_NAMES] as unknown as string[]), iconAfter: bool, weight: num(100, 900), align: en(['left', 'center', 'right']),
  },
  image: { src: media, alt: str(200), fit: en(['cover', 'contain']), ratio: RATIO, radius: num(0, 999), href: link, width: num(10, 1600), align: en(['left', 'center', 'right']), shape: en(['none', 'circle', 'arch', 'blob']) },
  video: { src: media, poster: media, autoplay: bool, loop: bool, muted: bool, controls: bool, ratio: RATIO, radius: num(0, 999), start: num(0, 86400), end: num(0, 86400), progress: bool, fit: en(['cover', 'contain']), width: num(10, 1600), align: en(['left', 'center', 'right']) },
  icon: { name: icon, size: num(10, 240), color: col, bg: col, bgShape: en(['none', 'circle', 'square', 'rounded']), padding: num(0, 60), align: en(['left', 'center', 'right']) },
  illustration: { name: en(ILLUSTRATION_NAMES as unknown as string[]), size: num(40, 900), color: col, color2: col, align: en(['left', 'center', 'right']) },
  badge: { text: str(80), bg: col, color: col, radius: num(0, 999), icon: en(['', ...ICON_NAMES] as unknown as string[]), size: num(8, 60), weight: num(100, 900), uppercase: bool, align: en(['left', 'center', 'right']), borderColor: col },
  countdown: {
    mode: en(['date', 'evergreen']), endAt: isoDate, minutes: num(1, 525600), look: en(['boxes', 'plain', 'pill']), bg: col, color: col, size: num(10, 120),
    expiredText: str(200), showLabels: bool, hideWhenDone: bool, align: en(['left', 'center', 'right']), labelDays: str(20), labelHours: str(20), labelMinutes: str(20), labelSeconds: str(20),
  },
  coupon: { code: str(60), label: str(80), bg: col, color: col, borderColor: col, dashed: bool, copyLabel: str(30), copiedLabel: str(30), size: num(10, 80), align: en(['left', 'center', 'right']), radius: num(0, 999) },
  email_form: { placeholder: str(80), buttonLabel: str(60), successText: str(300), successCode: str(40), consentText: str(300), bg: col, color: col, inputBg: col, inputColor: col, radius: num(0, 999), layout: en(['inline', 'stack']) },
  float_card: { icon: en(['', ...ICON_NAMES] as unknown as string[]), title: str(120), subtitle: str(200), bg: col, color: col, subColor: col, iconBg: col, iconColor: col, radius: num(0, 99), shadow: bool, href: link, size: num(10, 40), floatMotion: bool },
  shape: { shape: en(['circle', 'blob', 'arch', 'ring', 'dots', 'stripes', 'wave', 'square', 'triangle', 'star', 'diamond', 'cross']), color: col, color2: col, size: num(10, 1600), opacity: num(0, 100), rotate: num(-360, 360), blur: num(0, 80) },
  divider: { look: en(['line', 'dashed', 'dots', 'ornament']), color: col, thickness: num(1, 20), width: num(5, 100), align: en(['left', 'center', 'right']) },
  spacer: { height: num(0, 400) },
};

const FLOAT_ANIMS = ['none', 'float', 'pulse', 'spin', 'bounce', 'sway'];
function cleanBlock(raw: unknown, i: number, columns: number): Record<string, unknown> {
  const path = `design.blocks[${i}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad(path, 'must be an object');
  const b = raw as Record<string, unknown>;
  const type = b.type as (typeof CAMPAIGN_BLOCK_TYPES)[number];
  if (!CAMPAIGN_BLOCK_TYPES.includes(type)) bad(`${path}.type`, 'is not a known block type');
  const id = String(b.id ?? '');
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) bad(`${path}.id`, 'is not valid');
  const out: Record<string, unknown> = { id, type };
  if (b.column !== undefined && b.column !== null) {
    if (!Number.isInteger(b.column) || (b.column as number) < 1 || (b.column as number) > Math.max(columns, 1)) bad(`${path}.column`, `must be a whole number from 1 to ${columns}`);
    out.column = b.column;
  }
  if (b.hidden !== undefined) { bool(b.hidden, `${path}.hidden`); out.hidden = b.hidden; }
  // props
  const props: Record<string, unknown> = {};
  if (b.props !== undefined && b.props !== null) {
    if (typeof b.props !== 'object' || Array.isArray(b.props)) bad(`${path}.props`, 'must be an object');
    const spec = BLOCK_PROPS[type];
    for (const [k, v] of Object.entries(b.props as Record<string, unknown>)) {
      if (v === null) continue;
      const check = spec[k];
      if (!check) bad(`${path}.props.${k}`, 'is not an option of this block');
      props[k] = check(v, `${path}.props.${k}`);
    }
  }
  out.props = props;
  // free placement ("floating" element: a card, picture, shape...) in % of the container
  if (b.float !== undefined && b.float !== null) {
    if (typeof b.float !== 'object' || Array.isArray(b.float)) bad(`${path}.float`, 'must be an object');
    const f = b.float as Record<string, unknown>;
    out.float = {
      x: num(-50, 150)(f.x ?? 50, `${path}.float.x`), y: num(-50, 150)(f.y ?? 50, `${path}.float.y`),
      w: f.w === undefined || f.w === null ? null : num(10, 1600)(f.w, `${path}.float.w`),
      rotate: num(-360, 360)(f.rotate ?? 0, `${path}.float.rotate`), z: num(1, 50)(f.z ?? 5, `${path}.float.z`),
      anim: en(FLOAT_ANIMS)(f.anim ?? 'none', `${path}.float.anim`),
      mobile: f.mobile === undefined ? 'show' : en(['show', 'hide'])(f.mobile, `${path}.float.mobile`),
    };
  }
  if (b.style !== undefined && b.style !== null) { validateBlockStyle(b.style); out.style = b.style; }
  return out;
}

const PATTERNS = ['dots', 'grid', 'diagonal', 'arches', 'waves', 'crosses', 'confetti', 'stars'];
const POSITIONS = ['center', 'top', 'bottom', 'left', 'right', 'top-left', 'top-right', 'bottom-left', 'bottom-right'];
const ANIMS_IN = ['none', 'fade', 'slide-up', 'slide-down', 'slide-left', 'slide-right', 'zoom', 'bounce', 'flip'];

const DESIGN_KEYS: Record<string, Check> = {
  columns: (v, p) => { if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 4) bad(p, 'must be 1 to 4'); return v; },
  gap: num(0, 160), valign: en(['start', 'center', 'end', 'stretch']), stackOnPhone: bool,
  shape: en(['rounded', 'square', 'arch', 'pill', 'blob', 'ticket']), radius: num(0, 200),
  width: en(['auto', 'xs', 'sm', 'md', 'lg', 'xl', 'full']), maxWidth: num(200, 2000), minHeight: num(0, 1400),
  paddingX: num(0, 240), paddingY: num(0, 240), position: en(POSITIONS), offsetX: num(0, 240), offsetY: num(0, 240),
  shadow: en(['none', 'soft', 'medium', 'strong', 'glow']), textColor: col, fontScale: num(0.5, 2.5), font: en(['theme', 'serif', 'mono', 'rounded']),
  animationIn: en(ANIMS_IN), animationOut: en(['none', 'fade', 'slide-up', 'slide-down', 'zoom']), speed: en(['fast', 'normal', 'slow']),
  autoCloseSec: num(0, 3600), lockScroll: bool, sticky: bool, fullBleed: bool, minimizable: bool, teaserText: str(60),
};

function cleanObject(raw: unknown, path: string, spec: Record<string, Check>): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return bad(path, 'must be an object');
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === null) continue;
    const check = spec[k];
    if (!check) bad(`${path}.${k}`, 'is not a known option');
    out[k] = check(v, `${path}.${k}`);
  }
  return out;
}

export function cleanDesign(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return { columns: 1, blocks: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) return bad('design', 'must be an object');
  const d = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d)) if (!['blocks', 'background', 'border', 'overlay', 'closeButton', 'columnWidths'].includes(k)) rest[k] = v;
  Object.assign(out, cleanObject(rest, 'design', DESIGN_KEYS));
  const columns = (out.columns as number | undefined) ?? 1;
  out.columns = columns;
  out.background = cleanObject(d.background, 'design.background', {
    type: en(['none', 'color', 'gradient', 'image', 'video', 'pattern']), color: col, color2: col, angle: num(0, 360), image: media, video: media, imageFit: en(['cover', 'contain']), imagePos: en(['center', 'top', 'bottom', 'left', 'right']),
    pattern: en(PATTERNS), patternColor: col, patternOpacity: num(0, 100), patternSize: num(8, 200), overlayColor: col, overlayOpacity: num(0, 100), blur: num(0, 40),
  });
  out.border = cleanObject(d.border, 'design.border', { width: num(0, 24), color: col, style: en(['solid', 'dashed', 'dotted', 'double']) });
  out.overlay = cleanObject(d.overlay, 'design.overlay', { on: bool, color: col, opacity: num(0, 100), blur: num(0, 30), closeOnClick: bool });
  out.closeButton = cleanObject(d.closeButton, 'design.closeButton', { show: bool, look: en(['plain', 'circle', 'pill']), position: en(['inside-right', 'inside-left', 'outside']), color: col, bg: col });
  if (d.columnWidths !== undefined && d.columnWidths !== null) {
    if (!Array.isArray(d.columnWidths) || d.columnWidths.length > 4 || d.columnWidths.some(n => typeof n !== 'number' || !(n >= 1 && n <= 12))) bad('design.columnWidths', 'must be up to 4 numbers from 1 to 12');
    out.columnWidths = d.columnWidths;
  }
  const blocks = d.blocks === undefined ? [] : d.blocks;
  if (!Array.isArray(blocks)) bad('design.blocks', 'must be a list');
  if ((blocks as unknown[]).length > MAX_BLOCKS_PER_CAMPAIGN) bad('design.blocks', `can hold up to ${MAX_BLOCKS_PER_CAMPAIGN} elements`);
  const ids = new Set<string>();
  out.blocks = (blocks as unknown[]).map((b, i) => {
    const c = cleanBlock(b, i, columns);
    if (ids.has(c.id as string)) bad(`design.blocks[${i}].id`, 'is used twice');
    ids.add(c.id as string);
    return c;
  });
  return out;
}

const PATH_PATTERN: Check = (v, p) => { if (typeof v !== 'string' || v.length > 200 || !/^\/[A-Za-z0-9\-._~%/*]*$/.test(v)) bad(p, 'must be a store path like /collections/* (letters, numbers, - _ . / and * only)'); return v; };
const listOf = (item: Check, max: number): Check => (v, p) => { if (!Array.isArray(v) || v.length > max) bad(p, `must be a list of up to ${max}`); return (v as unknown[]).map((x, i) => item(x, `${p}[${i}]`)); };
const timeHm: Check = (v, p) => { if (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) bad(p, 'must be a time like 09:30'); return v; };
const countryCode: Check = (v, p) => { if (typeof v !== 'string' || !/^[A-Za-z]{2}$/.test(v)) bad(p, 'must be a 2-letter country code'); return (v as string).toUpperCase(); };
const langCode: Check = (v, p) => { if (typeof v !== 'string' || !/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(v)) bad(p, 'must be a language code like en or ur'); return v; };

export function cleanRules(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return bad('rules', 'must be an object');
  const r = raw as Record<string, unknown>;
  const out: Record<string, unknown> = cleanObject(
    Object.fromEntries(Object.entries(r).filter(([k]) => !['audience', 'schedule', 'frequency', 'pageList', 'excludePaths'].includes(k))),
    'rules',
    {
      trigger: en(['load', 'delay', 'scroll', 'exit', 'cart_add', 'click']), delaySec: num(0, 3600), scrollPct: num(1, 100), pages: en(['all', 'home', 'product', 'collection', 'cart', 'blog', 'custom']),
      priority: num(0, 1000), clickId: name(40), minPageViews: num(1, 100), maxPerSession: num(1, 100),
    },
  );
  if (r.pageList !== undefined && r.pageList !== null) out.pageList = listOf(PATH_PATTERN, 50)(r.pageList, 'rules.pageList');
  if (r.excludePaths !== undefined && r.excludePaths !== null) out.excludePaths = listOf(PATH_PATTERN, 50)(r.excludePaths, 'rules.excludePaths');
  out.audience = cleanObject(r.audience, 'rules.audience', {
    visitor: en(['all', 'new', 'returning']), auth: en(['all', 'guest', 'logged_in']), cart: en(['any', 'empty', 'has_items']), devices: en(['all', 'desktop', 'mobile']),
    countries: listOf(countryCode, 250), languages: listOf(langCode, 30), cartMinValue: num(0, 100000000),
    segmentId: (v, p) => { if (typeof v !== 'string' || !/^[a-f0-9]{24}$/i.test(v)) bad(p, 'must be a saved customer segment'); return v; },
  });
  out.schedule = cleanObject(r.schedule, 'rules.schedule', {
    startAt: isoDate, endAt: isoDate, days: listOf((v, p) => { if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 6) bad(p, 'must be 0 (Sunday) to 6'); return v; }, 7), fromTime: timeHm, toTime: timeHm,
  });
  out.frequency = cleanObject(r.frequency, 'rules.frequency', { mode: en(['always', 'once', 'session', 'days']), days: num(1, 365), afterConvert: en(['never', 'normal']) });
  return out;
}

/** Everything a seller may send for a campaign, cleaned. Throws a readable 400 on anything unknown or out of range. */
export function cleanCampaignInput(input: { name?: unknown; kind?: unknown; design?: unknown; rules?: unknown }, partial: boolean): { name?: string; kind?: string; design?: Record<string, unknown>; rules?: Record<string, unknown> } {
  const out: { name?: string; kind?: string; design?: Record<string, unknown>; rules?: Record<string, unknown> } = {};
  if (input.name !== undefined || !partial) {
    const n = typeof input.name === 'string' ? input.name.trim() : '';
    if (!n || n.length > 120) bad('name', 'is required (up to 120 characters)');
    out.name = n;
  }
  if (input.kind !== undefined || !partial) out.kind = en(CAMPAIGN_KINDS as unknown as string[])(input.kind, 'kind') as string;
  if (input.design !== undefined || !partial) out.design = cleanDesign(input.design);
  if (input.rules !== undefined || !partial) out.rules = cleanRules(input.rules);
  const size = Buffer.byteLength(JSON.stringify({ d: out.design, r: out.rules }));
  if (size > 900_000) bad('design', 'is too large; remove some pictures or elements');
  return out;
}
