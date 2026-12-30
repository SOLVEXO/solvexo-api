import { createHash } from 'crypto';

/**
 * "New sign-in" emails for sellers and staff. A device is the browser + system without version numbers, so a browser
 * update or a changing mobile IP does not raise an alert.
 */
export const deviceKey = (userAgent: string): string =>
  createHash('sha256').update(userAgent.slice(0, 300).replace(/[\d._]+/g, '')).digest('hex').slice(0, 24);

const MAX_DEVICES = 20;
const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Remembers the device; true only for a device never seen on an account that already had one. */
export async function isNewDevice(model: any, accountId: unknown, userAgent: string): Promise<boolean> {
  const key = deviceKey(userAgent);
  const before: any = await model.findOneAndUpdate(
    { _id: accountId, knownDevices: { $ne: key } },
    { $push: { knownDevices: { $each: [key], $slice: -MAX_DEVICES } } },
    { new: false },
  ).select('+knownDevices').lean();
  return !!before?.knownDevices?.length;
}

export function newSignInMail(name: string | null | undefined, userAgent: string, ip?: string) {
  return {
    subject: 'New sign-in to your account',
    html: `<p>Hi ${esc(name || 'there')},</p><p>Your account was just signed in to from a device we have not seen before.</p>`
      + `<p>Device: ${esc(userAgent.slice(0, 120))}${ip ? `<br>IP address: ${esc(ip)}` : ''}</p>`
      + '<p>If this was you, there is nothing to do. If it was not, change your password and use "Log out of all devices" on your account page.</p>',
  };
}

/** Never throws and never delays the sign-in: call without await. */
export async function alertNewSignIn(
  model: any,
  account: { _id: unknown; email?: string; name?: string | null },
  send: (to: string, subject: string, html: string) => Promise<unknown>,
  userAgent?: string,
  ip?: string,
): Promise<void> {
  try {
    if (!userAgent || !account.email) return;
    if (!(await isNewDevice(model, account._id, userAgent))) return;
    const mail = newSignInMail(account.name, userAgent, ip);
    await send(account.email, mail.subject, mail.html);
  } catch {
    // an alert must never break a sign-in
  }
}
