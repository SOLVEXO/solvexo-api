/* eslint-disable prettier/prettier */
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { REQUIRE_PERMISSION_KEY } from '../auth/decorators/require-permission.decorator';
import { AdminWooMigrationController, WooMigrationController } from './woo-migration.controller';
import { ShopifyMigrationController } from '../shopify-migration/shopify-migration.controller';

/** RolesGuard as Nest runs it, for a caller with this role, on one route of a controller. */
function rolesAllow(controller: any, method: string, role: string) {
  const ctx: any = {
    getHandler: () => controller.prototype[method],
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => ({ user: { userId: 'u1', role } }) }),
  };
  try { return new RolesGuard(new Reflector()).canActivate(ctx); } catch (e) { if (e instanceof ForbiddenException) return false; throw e; }
}

describe('WooCommerce move: who can use it', () => {
  it('seller routes: the store owner, or staff whose role has store_moves.manage (not buyers, not admins)', () => {
    for (const C of [WooMigrationController, ShopifyMigrationController]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, C)).toEqual([JwtAuthGuard, RolesGuard, PermissionsGuard]);
      expect(Reflect.getMetadata(ROLES_KEY, C)).toEqual(['seller', 'staff']);
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, C)).toEqual(['store_moves.manage']);
    }
    expect(Reflect.getMetadata(PATH_METADATA, WooMigrationController)).toBe('api/stores/:storeId/woo-migration');
    expect(Reflect.getMetadata(PATH_METADATA, ShopifyMigrationController)).toBe('api/stores/:storeId/shopify-migration');
    for (const m of ['get', 'connect', 'upload', 'start', 'report', 'invitePreview', 'invites', 'disconnect']) {
      expect(rolesAllow(WooMigrationController, m, 'seller')).toBe(true);
      expect(rolesAllow(WooMigrationController, m, 'staff')).toBe(true);
      expect(rolesAllow(WooMigrationController, m, 'user')).toBe(false);
      expect(rolesAllow(WooMigrationController, m, 'admin')).toBe(false);
    }
  });

  it('staff act for the store owner, so the service ownership check passes only for their own store', async () => {
    const woo: any = { get: jest.fn(async () => ({})) };
    await new WooMigrationController(woo).get({ user: { userId: 'staff1', role: 'staff', sellerId: 'owner1', name: 'Bilal' } }, 'store1');
    expect(woo.get).toHaveBeenCalledWith('store1', { kind: 'seller', sellerId: 'owner1', name: 'Bilal' });
    const shop: any = { start: jest.fn(async () => ({})) };
    await new ShopifyMigrationController(shop).start({ user: { userId: 'staff1', role: 'staff', sellerId: 'owner1', name: 'Bilal' } }, 'store1', {});
    expect(shop.start).toHaveBeenCalledWith('store1', { kind: 'seller', sellerId: 'owner1', name: 'Bilal' }, { catchUp: false });
  });

  it('a seller acts only as themselves (the service then checks the store is theirs)', async () => {
    const svc: any = { get: jest.fn(async () => ({})), upload: jest.fn(async () => ({})) };
    const c = new WooMigrationController(svc);
    await c.get({ user: { userId: 'seller1', role: 'seller', name: 'Ali' } }, 'store1');
    expect(svc.get).toHaveBeenCalledWith('store1', { kind: 'seller', sellerId: 'seller1', name: 'Ali' });
    const file: any = { originalname: 'p.csv', buffer: Buffer.from('x') };
    await c.upload({ user: { userId: 'seller1', role: 'seller' } }, 'store1', file, { kind: 'products_csv' });
    expect(svc.upload).toHaveBeenCalledWith('store1', { kind: 'seller', sellerId: 'seller1', name: undefined }, file, 'products_csv');
  });

  it('admin routes: admins with the sales.manage permission only', () => {
    expect(Reflect.getMetadata(PATH_METADATA, AdminWooMigrationController)).toBe('api/admin/woo-migrations');
    expect(Reflect.getMetadata(GUARDS_METADATA, AdminWooMigrationController)).toEqual([JwtAuthGuard, RolesGuard, PermissionsGuard]);
    expect(Reflect.getMetadata(ROLES_KEY, AdminWooMigrationController)).toEqual(['admin']);
    expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, AdminWooMigrationController)).toEqual(['sales.manage']);
    for (const m of ['list', 'get', 'connect', 'upload', 'start', 'report', 'invitePreview', 'invites', 'disconnect']) {
      expect(rolesAllow(AdminWooMigrationController, m, 'admin')).toBe(true);
      expect(rolesAllow(AdminWooMigrationController, m, 'seller')).toBe(false);
      expect(rolesAllow(AdminWooMigrationController, m, 'staff')).toBe(false);
    }
  });

  it('an admin acts as an admin (recorded as who started the move)', async () => {
    const svc: any = { start: jest.fn(async () => ({})), listAll: jest.fn(async () => []) };
    const c = new AdminWooMigrationController(svc);
    await c.start({ user: { userId: 'adm', name: 'Sara' } }, 'store1', { catchUp: true });
    expect(svc.start).toHaveBeenCalledWith('store1', { kind: 'admin', adminId: 'adm', name: 'Sara' }, { catchUp: true });
    await c.start({ user: { userId: 'adm' } }, 'store1', { catchUp: 'yes' as any });
    expect(svc.start).toHaveBeenLastCalledWith('store1', expect.anything(), { catchUp: false });
  });
});
