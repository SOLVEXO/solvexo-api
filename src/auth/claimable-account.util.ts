/**
 * A store buyer row that nobody owns yet, so signing up with that email may take it over instead of answering
 * "User already exists" (Shopify: a customer the merchant added can create their account later):
 *  - a profile the seller typed in: no password and no social provider, so nobody can sign in with it, or
 *  - an unfinished sign-up whose OTP has expired (while its OTP is still live, the person who started it is mid-way
 *    and a second sign-up must not cut their code off).
 * Either way the new password only takes effect after the OTP that goes to that email's inbox is entered.
 * A guest checkout session and a deleted account are never claimable; neither is a verified account with a password or provider.
 */
export function isClaimableBuyerAccount(
  user: {
    isVerified?: boolean; password?: string | null; providerId?: string | null; authProvider?: string | null;
    isGuest?: boolean; isDelete?: boolean; otpExpiresAt?: Date | string | null;
  } | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!user || user.isGuest || user.isDelete) return false;
  if (!user.password && !user.providerId && !user.authProvider) return true;
  if (user.isVerified) return false;
  return !user.otpExpiresAt || new Date(user.otpExpiresAt).getTime() <= now;
}
