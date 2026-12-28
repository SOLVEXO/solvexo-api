/**
 * Quantities: whole units, or — for a weighed (kg) item only — up to 3 decimals. Counters of kg stock must not drift (10 − 0.3 − 0.4 = 9.3,
 * not 9.299999999999999), so a fractional change is applied as an exact 3-decimal pipeline update instead of `$inc`.
 */
export const q3 = (n: number): number => Math.round(Number(n || 0) * 1000) / 1000;

/** True when [n] is a finite number with at most 3 decimals. */
export const hasAtMost3Decimals = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && Math.abs(Math.round(n * 1000) - n * 1000) < 1e-6;

/** A positive quantity: whole units, or (when [weighed]) up to 3 decimals. */
export const isValidQty = (n: unknown, weighed: boolean): n is number => (weighed ? hasAtMost3Decimals(n) : Number.isInteger(n)) && (n as number) > 0;

/** `{ $inc: { [field]: d } }` for a whole change; for a fraction, an exact 3-decimal add (use with [pipeOpts]). */
export const incField = (field: string, d: number): any => (Number.isInteger(d) ? { $inc: { [field]: d } } : [{ $set: { [field]: { $round: [{ $add: [`$${field}`, d] }, 3] } } }]);

/** Extra query options a pipeline update needs (none for a plain `$inc`). */
export const pipeOpts = (d: number): any => (Number.isInteger(d) ? {} : { updatePipeline: true });
