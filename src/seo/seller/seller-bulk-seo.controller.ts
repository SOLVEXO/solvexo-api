import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '@/auth/guards/jwt-auth.guard';
import { RolesGuard } from '@/auth/guards/roles.guard';
import { PermissionsGuard } from '@/auth/guards/permissions.guard';
import { Roles } from '@/auth/decorators/roles.decorator';
import { RequirePermission } from '@/auth/decorators/require-permission.decorator';
import { DatabaseService } from '@/database/databaseservice';
import { verifyStoreOwnershipStrict } from '@/common/store-ownership.util';
import { actingSellerId } from '@/common/acting-seller-id.util';
import { SeoResponseInterceptor } from '../seo-response.interceptor';
import { SeoBulkService } from '../services/seo-bulk.service';
import { BULK_SEO_TYPES, BulkSeoSaveDto, BulkSeoType } from '../dto/bulk-seo.dto';

@ApiTags('Seller SEO — Bulk editor')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@UseInterceptors(SeoResponseInterceptor)
@Controller('api/store/:storeId/seo/bulk')
export class SellerBulkSeoController {
  constructor(
    private readonly bulk: SeoBulkService,
    private readonly db: DatabaseService,
  ) {}

  @RequirePermission('seo.view', 'seo.manage')
  @Get()
  async list(@Req() req: any, @Param('storeId') storeId: string, @Query('type') type: string) {
    await verifyStoreOwnershipStrict(this.db.repositories.storeModel, storeId, actingSellerId(req.user));
    if (!BULK_SEO_TYPES.includes(type as BulkSeoType)) throw new BadRequestException('Unknown page type.');
    return this.bulk.list(storeId, type as BulkSeoType);
  }

  @RequirePermission('seo.manage')
  @UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }))
  @Post()
  async save(@Req() req: any, @Param('storeId') storeId: string, @Body() dto: BulkSeoSaveDto) {
    await verifyStoreOwnershipStrict(this.db.repositories.storeModel, storeId, actingSellerId(req.user));
    return this.bulk.save(storeId, dto.items, { id: req.user.userId, role: req.user.role });
  }
}
