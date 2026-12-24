import { JwtService } from '@nestjs/jwt';
import { RedisService } from '@/redis/redis.service';
import { DatabaseService } from '@/database/databaseservice';

/**
 * Same session rules the HTTP JwtAuthGuard applies, for a socket handshake:
 * signature, Redis session (when Redis is up), tokenVersion, owner status for
 * staff. Returns the verified payload, or throws.
 */
export async function verifySocketToken(
  token: string,
  jwt: JwtService,
  redis: RedisService,
  db: DatabaseService,
): Promise<any> {
  if (!token) throw new Error('Missing token');
  const payload: any = jwt.verify(token, { secret: process.env.JWT_SECRET });
  if (payload.typ === 'refresh') throw new Error('Refresh token');
  // POS device / PIN tokens are not account sessions.
  if (payload.type === 'pos_device' || payload.type === 'pos_employee') throw new Error('Not an account session');

  if (redis.isConnected) {
    const live = await redis.get(token);
    if (!live) throw new Error('Session expired');
  }

  // Guest sessions and view-as tokens have their own rules; signature + session are enough for them.
  if (payload.guest === true || payload.viewAs) return payload;

  const repos = db.repositories as any;
  const model =
    payload.role === 'user' ? repos.userModel
    : payload.role === 'seller' ? repos.sellerModel
    : payload.role === 'admin' ? repos.adminModel
    : payload.role === 'staff' ? repos.staffMemberModel
    : null;
  if (model && payload.sub) {
    const account: any = await model
      .findById(payload.sub)
      .select(payload.role === 'staff' ? 'tokenVersion sellerId status' : 'tokenVersion')
      .lean();
    if (!account || (account.tokenVersion ?? 0) !== (payload.tokenVersion ?? 0)) throw new Error('Session revoked');
    if (payload.role === 'staff') {
      const owner: any = await repos.sellerModel.findById(account.sellerId).select('status isDelete').lean();
      if (!owner || owner.isDelete || (owner.status && owner.status !== 'active')) throw new Error('Session revoked');
    }
  }
  return payload;
}
