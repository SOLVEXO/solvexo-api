import { Body, Controller, Delete, Get, Param, Post, Req, UseGuards, UsePipes, ValidationPipe } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { BrandsService } from './brands.service';

class UpsertBrandDto {
  @IsString() @MaxLength(80) name: string;
  @IsOptional() @IsString() @MaxLength(1000) logoUrl?: string | null;
}

@ApiTags('Brands')
@ApiBearerAuth()
@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
@Controller('api/brands')
export class BrandsController {
  constructor(private readonly brands: BrandsService) {}

  /** Public — the storefront menu reads logos from here. */
  @Get('public/:storeId')
  listPublic(@Param('storeId') storeId: string) { return this.brands.listPublic(storeId); }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard) @Roles('seller', 'staff') @RequirePermission('content.menus.manage')
  @Get(':storeId')
  list(@Req() req: any, @Param('storeId') storeId: string) { return this.brands.list(storeId, actingSellerId(req.user)); }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard) @Roles('seller', 'staff') @RequirePermission('content.menus.manage')
  @Post(':storeId')
  upsert(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: UpsertBrandDto) {
    return this.brands.upsert(storeId, actingSellerId(req.user), dto.name, dto.logoUrl ?? null);
  }

  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard) @Roles('seller', 'staff') @RequirePermission('content.menus.manage')
  @Delete(':storeId/:brandId')
  remove(@Req() req: any, @Param('storeId') storeId: string, @Param('brandId') brandId: string) {
    return this.brands.remove(storeId, actingSellerId(req.user), brandId);
  }
}
