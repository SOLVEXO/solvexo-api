import { BadRequestException } from '@nestjs/common';

/** Seller-defined extra checkout questions (e.g. CNIC, delivery time). Max 5 per store. */
export interface CheckoutFieldDef { id: string; label: string; type: 'text' | 'select' | 'checkbox'; options: string[]; required: boolean }

export const MAX_CHECKOUT_FIELDS = 5;
const ID_RE = /^[a-z0-9_]{1,24}$/;

/** Validates what the seller saved; throws a readable 400 so nothing odd ever lands in the store document. */
export function sanitizeFieldDefs(input: unknown): CheckoutFieldDef[] {
  if (!Array.isArray(input)) throw new BadRequestException('checkoutFields must be a list');
  if (input.length > MAX_CHECKOUT_FIELDS) throw new BadRequestException(`You can add up to ${MAX_CHECKOUT_FIELDS} extra checkout fields`);
  const seen = new Set<string>();
  return input.map((raw: any) => {
    const id = String(raw?.id ?? '');
    if (!ID_RE.test(id)) throw new BadRequestException('Each checkout field needs a valid id');
    if (seen.has(id)) throw new BadRequestException('Checkout field ids must be unique');
    seen.add(id);
    const label = String(raw?.label ?? '').trim();
    if (!label || label.length > 60) throw new BadRequestException('Each checkout field needs a label of up to 60 characters');
    const type = raw?.type;
    if (type !== 'text' && type !== 'select' && type !== 'checkbox') throw new BadRequestException('Checkout field type must be text, select or checkbox');
    let options: string[] = [];
    if (type === 'select') {
      options = (Array.isArray(raw?.options) ? raw.options : []).map((o: unknown) => String(o ?? '').trim()).filter(Boolean);
      if (options.length < 2 || options.length > 20 || options.some(o => o.length > 60)) throw new BadRequestException(`"${label}" needs 2 to 20 choices of up to 60 characters`);
    }
    return { id, label, type, options, required: raw?.required === true };
  });
}

export function sanitizeLabels(input: unknown): Record<string, string> | null {
  if (input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('checkoutLabels must be an object');
  const allowed = ['phone', 'addressLine2', 'city', 'state', 'zipCode'];
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (!allowed.includes(k)) throw new BadRequestException(`Unknown checkout label: ${k}`);
    const text = String(v ?? '').trim();
    if (text.length > 40) throw new BadRequestException('Checkout labels can be up to 40 characters');
    if (text) out[k] = text;
  }
  return out;
}

/** Cleans what the buyer typed against the seller's definitions. `enforceRequired` is used right before payment. */
export function cleanValues(defs: CheckoutFieldDef[], values: unknown, enforceRequired: boolean): Record<string, string> {
  const src = values && typeof values === 'object' && !Array.isArray(values) ? (values as Record<string, unknown>) : {};
  const out: Record<string, string> = {};
  for (const d of defs) {
    let v = typeof src[d.id] === 'string' ? (src[d.id] as string).trim() : '';
    if (d.type === 'text') v = v.slice(0, 200);
    if (d.type === 'select' && v && !d.options.includes(v)) throw new BadRequestException(`Choose one of the options for "${d.label}"`);
    if (d.type === 'checkbox') v = v === 'true' ? 'true' : '';
    if (enforceRequired && d.required && !v) throw new BadRequestException(`Please fill in "${d.label}" to continue`);
    if (v) out[d.id] = v;
  }
  return out;
}

/** What is stored on the order: the label is frozen so later edits of the field never rewrite old orders. */
export function snapshotValues(defs: CheckoutFieldDef[], values: Record<string, string> | undefined | null) {
  return defs.filter(d => values?.[d.id]).map(d => ({ id: d.id, label: d.label, value: d.type === 'checkbox' ? 'Yes' : String(values![d.id]) }));
}
