/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsEnum, IsNumber, IsOptional, IsDateString, IsBoolean, IsArray, IsObject, Min } from 'class-validator';
import { IsMongoId } from 'class-validator';

export class UpdateAutomaticDiscountDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiProperty({ required: false, enum: ['percentage', 'fixed', 'bogo', 'free_shipping'] })
  @IsOptional()
  @IsEnum(['percentage', 'fixed', 'bogo', 'free_shipping'])
  discountType?: 'percentage' | 'fixed' | 'bogo' | 'free_shipping';

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  discountValue?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  @Min(1)
  buyQuantity?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  @Min(1)
  getQuantity?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  @Min(1)
  getDiscountPercent?: number;

  @ApiProperty({ required: false, enum: ['store', 'category', 'products', 'collections'] })
  @IsOptional()
  @IsEnum(['store', 'category', 'products', 'collections'])
  target?: 'store' | 'category' | 'products' | 'collections';

  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  categoryIds?: string[];

  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @IsMongoId({ each: true })
  collectionIds?: string[];

  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  productIds?: string[];

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  minOrderAmount?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsDateString()
  startsAt?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsDateString()
  endsAt?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiProperty({ required: false, description: 'Saved customer segment id — only its members get this discount (null = everyone)' })
  @IsOptional()
  @IsMongoId()
  customerSegmentId?: string | null;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  combinesWithCoupons?: boolean;

  @ApiProperty({ required: false, description: 'Till-only promotion rules — see PROMOTIONS_ADMIN_API.md (null clears)' })
  @IsOptional()
  @IsObject()
  pos?: Record<string, any> | null;
}
