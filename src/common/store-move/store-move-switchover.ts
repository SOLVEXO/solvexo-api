/* eslint-disable prettier/prettier */
/**
 * Switch-over steps shared by the store moves: old links → 301 redirects to the new pages, and the "set your password"
 * e-mails to imported customers. Each move keeps its own id-link collection; both read the same fields from it
 * (kind, localId, invitedAt).
 */
import { Model } from 'mongoose';
import { redirectKey } from '../../seo/services/seo-redirects.service';

const esc = (s: string) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c]!));

/** The invite: the store has moved; set a password with "Forgot password" (the store's normal one-time-code reset). */
export function inviteEmail(p: { storeName: string; origin: string; name: string | null; email: string }) {
  const store = esc(p.storeName || 'our store');
  const link = `${p.origin.replace(/\/+$/, '')}/forgot-password`;
  const hello = p.name && !p.name.includes('@') ? `Hi ${esc(p.name.split(' ')[0])},` : 'Hello,';
  const subject = `${p.storeName || 'Our store'} has a new home: set your password`;
  const html = `
<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#222;max-width:560px">
  <p>${hello}</p>
  <p>${store} has moved to a new online store. Your account came with us, including your past orders and saved address.</p>
  <p>For your security, passwords could not be moved. To sign in, set a new password:</p>
  <p style="margin:24px 0"><a href="${esc(link)}" style="background:#222;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;display:inline-block">Set your password</a></p>
  <p>On that page, enter <b>${esc(p.email)}</b> and we will email you a code.</p>
  <p style="color:#666;font-size:13px">Didn’t shop with ${store}? You can ignore this email; nothing changes unless you set a password.</p>
</div>`;
  return { subject, html, link };
}

export type MovedKind = 'product' | 'collection' | 'page' | 'blogPost';

/** One linked record with the new slug(s) it has here. */
export interface MovedRecordSlugs { kind: MovedKind; handle: string | null; slug: string | null; blogSlug: string | null }

/**
 * Looks up the new slugs of the linked records, asks `pairsOf` for old path → new path pairs, and adds each as a 301
 * through the store's normal redirects (Online Store → Redirects). A redirect the seller already has for that old path
 * is left alone (insert only).
 */
export async function writeMoveRedirects(
  repos: any,
  storeId: string,
  rows: { kind: string; handle: string | null; localId: any }[],
  pairsOf: (records: MovedRecordSlugs[]) => { source: string; destination: string }[],
) {
  const r = repos;
  const idsOf = (kind: string) => rows.filter((x) => x.kind === kind).map((x) => x.localId);
  const [products, collections, pages, posts] = await Promise.all([
    r.productModel.find({ _id: { $in: idsOf('product') }, isDelete: false }).select('slug').lean(),
    r.collectionModel.find({ _id: { $in: idsOf('collection') }, isDelete: { $ne: true } }).select('slug').lean(),
    r.storePageModel.find({ _id: { $in: idsOf('page') }, isDelete: false }).select('slug').lean(),
    r.blogPostModel.find({ _id: { $in: idsOf('blogPost') }, isDelete: false }).select('slug blogId').lean(),
  ]);
  const blogs: any[] = await r.blogModel.find({ _id: { $in: posts.map((p: any) => p.blogId).filter(Boolean) } }).select('slug').lean();
  const slugOf = new Map<string, string>([...products, ...collections, ...pages, ...posts].map((d: any) => [String(d._id), d.slug]));
  const blogOf = new Map<string, string | null>(posts.map((p: any) => [String(p._id), blogs.find((b: any) => String(b._id) === String(p.blogId))?.slug ?? null]));
  const pairs = pairsOf(rows.map((x) => ({ kind: x.kind as MovedKind, handle: x.handle, slug: slugOf.get(String(x.localId)) ?? null, blogSlug: blogOf.get(String(x.localId)) ?? null })));
  let created = 0, kept = 0;
  const problems: { ref: string; message: string }[] = [];
  for (const p of pairs) {
    const sourceKey = redirectKey(p.source);
    try {
      const res = await r.seoRedirectModel.updateOne(
        { storeId, isDelete: false, $or: [{ sourceKey }, { source: p.source }] },
        { $setOnInsert: { storeId, source: p.source, sourceKey, destination: p.destination, statusCode: 301, isActive: true, isDelete: false } },
        { upsert: true },
      );
      if (res.upsertedCount) created++; else kept++;
    } catch (e: any) {
      problems.push({ ref: p.source, message: `Redirect not added: ${String(e?.message ?? e).slice(0, 200)}` });
    }
  }
  return { created, kept, problems };
}

/** Imported customers who can get the email: a real address, never invited before, no password set yet. */
export async function moveInviteTargets(links: Model<any>, repos: any, storeId: string) {
  const rows: any[] = await links.find({ storeId, kind: 'customer', invitedAt: null }).select('localId').lean();
  if (!rows.length) return [];
  const users: any[] = await repos.userModel
    .find({ _id: { $in: rows.map((l) => l.localId) }, storeId, isDelete: { $ne: true }, isGuest: { $ne: true }, $or: [{ password: null }, { password: { $exists: false } }] })
    .select('name email').lean();
  return users.filter((u) => u.email && !/\.invalid$/i.test(u.email));
}

/** The store's name and the origin its customers know (its own domain when verified, else the solvexo.store address). */
export async function moveStoreOrigin(repos: any, storeId: string) {
  const store: any = await repos.storeModel.findOne({ _id: storeId }).select('name slug primaryDomain customDomain customDomainStatus').lean();
  const host = store?.primaryDomain || (store?.customDomain && store?.customDomainStatus === 'verified' ? store.customDomain : null);
  return { name: store?.name ?? 'Our store', origin: host ? `https://${String(host).replace(/^https?:\/\//, '')}` : `https://${store?.slug}.solvexo.store` };
}

/** The invite e-mail as the seller will see it (the first customer in line, or a sample). */
export async function moveInvitePreview(links: Model<any>, repos: any, storeId: string) {
  const targets = await moveInviteTargets(links, repos, storeId);
  const { name, origin } = await moveStoreOrigin(repos, storeId);
  const sample = inviteEmail({ storeName: name, origin, name: targets[0]?.name ?? 'Ayesha Khan', email: targets[0]?.email ?? 'customer@example.com' });
  return { count: targets.length, subject: sample.subject, html: sample.html, link: sample.link };
}

/** The worker: one email at a time; each customer is marked invited as soon as their email is accepted. */
export async function runMoveInvites(p: {
  migrations: Model<any>; links: Model<any>; repos: any; storeId: string; gapMs: number;
  email: { sendMail: (...args: any[]) => Promise<boolean> };
}) {
  const { migrations, links, repos, storeId, gapMs, email } = p;
  await migrations.updateOne({ storeId }, { $set: { 'invites.status': 'sending' } });
  const { name, origin } = await moveStoreOrigin(repos, storeId);
  let sent = 0, failed = 0;
  try {
    for (const u of await moveInviteTargets(links, repos, storeId)) {
      const msg = inviteEmail({ storeName: name, origin, name: u.name ?? null, email: u.email });
      // A store's customer mail: through the store's own email server when it has one, else the platform sender.
      const ok = await email.sendMail(u.email, msg.subject, msg.html, null, undefined, undefined, name, storeId);
      if (ok) { sent++; await links.updateOne({ storeId, kind: 'customer', localId: u._id }, { $set: { invitedAt: new Date() } }); }
      else failed++;
      await migrations.updateOne({ storeId }, { $set: { 'invites.sent': sent, 'invites.failed': failed } });
      if (gapMs) await new Promise((res) => setTimeout(res, gapMs));
    }
    await migrations.updateOne({ storeId }, { $set: { 'invites.status': 'done', 'invites.finishedAt': new Date() } });
  } catch (e: any) {
    await migrations.updateOne({ storeId }, { $set: { 'invites.status': 'failed', 'invites.finishedAt': new Date(), 'invites.error': String(e?.message ?? e).slice(0, 300) } });
  }
}
