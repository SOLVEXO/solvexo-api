/* eslint-disable prettier/prettier */
/** G6.7: which ways this account can prove it is the owner again (a password, and/or the Google/Apple identity linked to it). Additive on every seller session/profile response. */
export function reauthMethodsOf(account: any): string[] {
  const m: string[] = [];
  if (account?.password) m.push('password');
  if (account?.providerId && account?.authProvider === 'google') m.push('google');
  if (account?.providerId && account?.authProvider === 'apple') m.push('apple');
  return m;
}
