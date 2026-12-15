/* eslint-disable prettier/prettier */
import type { DatabaseService } from '../database/databaseservice';

export interface PaymentInstruction { label: string; details: string }

/**
 * The seller's own payment details (where the customer sends money): the store's Bank Transfer integration (bank account, JazzCash,
 * Easypaisa numbers, free text) plus its active custom manual payment methods. Used by every flow where a customer pays the seller by
 * transfer and uploads a receipt (membership renewals, booking advances). Returns [] when the store has set nothing up.
 */
export async function snapshotPaymentInstructions(db: Pick<DatabaseService, 'repositories'>, storeId: string): Promise<PaymentInstruction[]> {
  const r: any = db.repositories;
  const out: PaymentInstruction[] = [];
  const bank: any = await r.storeIntegrationModel.findOne({ storeId, type: 'payment', provider: 'bank_transfer' }).lean();
  const c = bank?.config ?? {};
  const lines = (...pairs: [string, any][]) => pairs.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n');
  const bankText = lines(['Bank', c.bankName], ['Account title', c.accountTitle], ['Account number', c.accountNumber], ['IBAN', c.iban]);
  if (bankText) out.push({ label: 'Bank transfer', details: bankText });
  if (c.jazzcashNumber) out.push({ label: 'JazzCash', details: `Number: ${c.jazzcashNumber}${c.accountTitle ? `\nAccount title: ${c.accountTitle}` : ''}` });
  if (c.easypaisaNumber) out.push({ label: 'EasyPaisa', details: `Number: ${c.easypaisaNumber}${c.accountTitle ? `\nAccount title: ${c.accountTitle}` : ''}` });
  if (c.instructions) out.push({ label: 'Instructions', details: String(c.instructions).slice(0, 2000) });
  const custom: any[] = await r.manualPaymentMethodModel.find({ storeId, isDelete: false, isActive: true }).sort({ sortOrder: 1 }).limit(10).lean();
  for (const m of custom) out.push({ label: String(m.name).slice(0, 60), details: String(m.instructions ?? '').slice(0, 2000) });
  return out;
}
