/* eslint-disable prettier/prettier */
import { ForbiddenException } from '@nestjs/common';

/** What a request's user may do to money and stock. Owners and admins may do everything. */
export function staffCan(user: any, permission: string): boolean {
  return user?.role !== 'staff' || (Array.isArray(user.permissions) && user.permissions.includes(permission));
}

/** An import or bulk tool must not change a price for someone who cannot change it on the product page. */
export function assertPriceAllowed(canEditPrice: boolean, patch: { price?: unknown; compareAtPrice?: unknown }): void {
  if (!canEditPrice && (patch.price !== undefined || patch.compareAtPrice !== undefined)) {
    throw new ForbiddenException("Your staff account doesn't have permission to edit product prices.");
  }
}
