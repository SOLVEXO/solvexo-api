/* eslint-disable prettier/prettier */
import { BadRequestException, Controller, Param, Post, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { ThemePackageService } from './theme-package.service';

// The admin half of the Liquid catalog: one ZIP upload per catalog entry. Lives next to the Liquid engine (not in
// theme-catalog/) so the catalog module does not depend on the store-theme module, which already depends on it.
@ApiTags('Admin Theme Catalog')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('admin')
@Controller('api/admin/theme-catalog')
export class AdminLiquidCatalogController {
  constructor(private readonly themePackageService: ThemePackageService) {}

  @RequirePermission('themes.manage')
  @Post(':id/liquid')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }))
  uploadLiquidPackage(@Req() req: any, @Param('id') id: string, @UploadedFile() file: Express.Multer.File) {
    if (!file) throw new BadRequestException('Theme ZIP file is required');
    return this.themePackageService.uploadCatalogPackage(id, String(req.user?.userId ?? 'admin'), file.buffer);
  }
}
