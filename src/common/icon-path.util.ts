import { BadRequestException } from '@nestjs/common';

/**
 * A seller-picked brand icon is stored as SVG path data (the `d` of a single <path> on a 24x24 grid), so storefronts draw it
 * with no icon library. Only path-data characters are allowed: markup, scripts and attributes cannot be smuggled in, and the
 * storefront builds the <svg>/<path> itself. Same rule as the storefront's `isSafeIconPath`.
 */
export const ICON_PATH_MAX = 20000;
const PATH_CHARS = /^[MmLlHhVvCcSsQqTtAaZz0-9eE\s,.+-]+$/;

/** '' for none; throws for anything that is not plain path data. */
export function iconPath(value: unknown, field: string): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new BadRequestException(`${field} must be text`);
  if (value.length > ICON_PATH_MAX) throw new BadRequestException(`${field} is too long`);
  if (!PATH_CHARS.test(value)) throw new BadRequestException(`${field} is not a valid icon`);
  return value;
}
