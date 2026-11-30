/* eslint-disable prettier/prettier */
import { AuditStoreWrites } from '@/activity-log/audit-store-writes';
import { BadRequestException, Body, Controller, Delete, Get, Param, Post, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { actingSellerId } from '../common/acting-seller-id.util';
import { StoreFontsService } from './store-fonts.service';
import { FONT_MAX_BYTES } from './font-file.util';

@ApiTags('Store fonts')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@RequirePermission('onlinestore.themes.manage')
@AuditStoreWrites('store_font', 'settings')
@Controller('api/store-fonts')
export class StoreFontsController {
  constructor(private readonly service: StoreFontsService) {}

  @Get(':storeId')
  list(@Req() req: any, @Param('storeId') storeId: string) {
    return this.service.list(storeId, actingSellerId(req.user));
  }

  /** multipart: `file` (woff2 / woff / ttf / otf, up to 2 MB) + `family`, optional `weight` (100-900) and `style` (normal | italic). */
  @Post(':storeId')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: FONT_MAX_BYTES + 1, files: 1 } }))
  upload(@Req() req: any, @Param('storeId') storeId: string, @UploadedFile() file: Express.Multer.File, @Body() body: { family?: string; weight?: string; style?: string }) {
    if (!file) throw new BadRequestException('Choose a font file.');
    return this.service.upload(storeId, actingSellerId(req.user), file, body ?? {});
  }

  @Delete(':storeId/:fontId')
  remove(@Req() req: any, @Param('storeId') storeId: string, @Param('fontId') fontId: string) {
    return this.service.remove(storeId, actingSellerId(req.user), fontId);
  }
}
