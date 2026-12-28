import { UnauthorizedException } from '@nestjs/common';

/** Sellers and buyers: this many wrong passwords in a row lock the account for a while (admins and staff have their own). */
export const MAX_LOGIN_FAILURES = 10;
export const LOCK_MINUTES = 15;

export function assertNotLocked(account: { lockedUntil?: Date | string | null }): void {
  if (account.lockedUntil && new Date(account.lockedUntil).getTime() > Date.now()) {
    throw new UnauthorizedException(`Too many wrong passwords. Try again in ${LOCK_MINUTES} minutes, or use "Forgot password".`);
  }
}

export async function recordLoginFailure(model: any, account: { _id: unknown }): Promise<void> {
  // $inc so parallel guesses are all counted.
  const updated: any = await model.findByIdAndUpdate(account._id, { $inc: { failedLoginCount: 1 } }, { new: true });
  if ((updated?.failedLoginCount ?? 0) >= MAX_LOGIN_FAILURES) {
    await model.updateOne({ _id: account._id }, { $set: { failedLoginCount: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60_000) } });
  }
}

export async function clearLoginFailures(model: any, account: { _id: unknown; failedLoginCount?: number; lockedUntil?: unknown }): Promise<void> {
  if (!account.failedLoginCount && !account.lockedUntil) return;
  await model.updateOne({ _id: account._id }, { $set: { failedLoginCount: 0, lockedUntil: null } });
}
