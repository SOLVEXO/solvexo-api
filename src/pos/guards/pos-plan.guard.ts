/* eslint-disable prettier/prettier */
import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { DatabaseService } from '@/database/databaseservice';
import { POS_PLAN_REQUIRED, storeHasPosPlan } from './pos-entitlement.guard';

const OBJECT_ID = /^[a-f0-9]{24}$/i;

/**
 * Plan gate of the WEB POS back office (`api/pos-web/:storeId/...`): the store's platform plan must include POS
 * (`posAllowed`, Grow and up). A Basic store gets nothing here, not even reads — unlike the till's own routes, which stay
 * open after a downgrade so an open drawer can still be closed (see PosEntitlementGuard).
 *
 * Always enforced (no rollout switch): these routes are new and were never open to anyone. Runs AFTER the login guard.
 */
@Injectable()
export class PosPlanGuard implements CanActivate {
  constructor(private readonly db: DatabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const storeId = String(req.params?.storeId ?? '');
    if (!OBJECT_ID.test(storeId)) throw new BadRequestException('Invalid store id');
    if (!(await storeHasPosPlan(this.db, storeId))) {
      throw new ForbiddenException({ statusCode: 403, code: POS_PLAN_REQUIRED, message: 'POS is not included in this store\'s plan. Upgrade to the Grow plan or higher to use it.' });
    }
    return true;
  }
}
