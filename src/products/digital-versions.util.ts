import { BadRequestException } from '@nestjs/common';
import { assertMoney } from './product-input.util';

/** Digital "versions" (Basic / Pro / ePub / PDF ...): a version is a variant of a digital product with its own price and its own files. */
export const MAX_DIGITAL_VERSIONS = 20;
export const VERSION_OPTION_NAME = 'Version';

export interface ParsedVersion {
  id: string | null;
  name: string;
  price: number;
  compareAtPrice: number | null;
  /** Indexes into product.digital.files this version delivers. Empty = every file. */
  fileIndexes: number[];
}

/**
 * Validates the seller's list of versions.
 * - one row = a plain product without versions (name is ignored and the variant gets no option);
 * - several rows = every row needs a unique name (case-insensitive);
 * - `fileIndexes` may only point at files the product really has (not archived); empty = all files.
 */
export function parseDigitalVersions(input: any, liveFileIndexes: number[]): { versions: ParsedVersion[]; named: boolean } {
  if (!Array.isArray(input) || input.length < 1) throw new BadRequestException('Add at least one version');
  if (input.length > MAX_DIGITAL_VERSIONS) throw new BadRequestException(`A product can have at most ${MAX_DIGITAL_VERSIONS} versions`);
  const named = input.length > 1;
  const live = new Set(liveFileIndexes);
  const seen = new Set<string>();
  const seenIds = new Set<string>();

  const versions = input.map((raw: any): ParsedVersion => {
    const name = named ? String(raw?.name ?? '').trim().slice(0, 60) : '';
    if (named) {
      if (!name) throw new BadRequestException('Each version needs a name');
      const key = name.toLowerCase();
      if (seen.has(key)) throw new BadRequestException(`Two versions are called "${name}"`);
      seen.add(key);
    }
    const price = assertMoney(raw?.price, 'Price');
    const compareAtPrice = raw?.compareAtPrice === undefined || raw?.compareAtPrice === null || raw?.compareAtPrice === '' ? null : assertMoney(raw.compareAtPrice, 'Compare-at price');

    const rawIdx = raw?.fileIndexes === undefined || raw?.fileIndexes === null ? [] : raw.fileIndexes;
    if (!Array.isArray(rawIdx)) throw new BadRequestException('fileIndexes must be a list');
    const fileIndexes = [...new Set<number>(rawIdx.map(Number))].sort((a, b) => a - b);
    for (const i of fileIndexes) {
      if (!Number.isInteger(i) || !live.has(i)) throw new BadRequestException(`"${name || 'This version'}" points at a file that does not exist`);
    }

    const id = raw?.id ? String(raw.id) : null;
    if (id) {
      if (seenIds.has(id)) throw new BadRequestException('The same version was sent twice');
      seenIds.add(id);
    }
    return { id, name, price, compareAtPrice, fileIndexes: named ? fileIndexes : [] };
  });
  return { versions, named };
}
