/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsEnum, IsNumber, IsOptional, IsDateString, IsBoolean, IsInt, Min, Max, IsArray, ArrayMaxSize, Matches } from 'class-validator';
import { IsMongoId } from 'class-validator';

export class CreateCouponDto {
  @ApiProperty({ example: 'BACK2SCHOOL' })
  @IsString()
  @IsNotEmpty()
  code: string;

  @ApiProperty({ enum: ['percentage', 'fixed', 'bogo', 'free_shipping'] })
  @IsEnum(['percentage', 'fixed', 'bogo', 'free_shipping'])
  discountType: 'percentage' | 'fixed' | 'bogo' | 'free_shipping';

  @ApiProperty({ example: 20 })
  @IsNumber()
  @Min(0)
  discountValue: number;

  @ApiProperty({ required: false, example: 50 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  minOrderAmount?: number;

  @ApiProperty({ required: false, description: 'G2.4: honour this coupon at the POS till (default false)' })
  @IsOptional()
  @IsBoolean()
  posEnabled?: boolean;

  @ApiProperty({ required: false, example: 100 })
  @IsOptional()
  @IsNumber()
  @Min(1)
  usageLimit?: number;

  @ApiProperty({ required: false, description: 'Minimum quantity of items (instead of / as well as a minimum amount)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  minQuantity?: number | null;

  @ApiProperty({ required: false, description: 'One use per customer' })
  @IsOptional()
  @IsBoolean()
  oncePerCustomer?: boolean;

  @ApiProperty({ required: false, description: 'Can be used on items that already have an automatic discount (default true)' })
  @IsOptional()
  @IsBoolean()
  combinesWithAutomatic?: boolean;

  @ApiProperty({ required: false, description: 'Saved customer segment id — only its members can redeem (null = everyone)' })
  @IsOptional()
  @IsMongoId()
  customerSegmentId?: string | null;

  @ApiProperty({ required: false, example: '2026-05-01', description: 'Coupon is inactive until this date — omit to activate immediately.' })
  @IsOptional()
  @IsDateString()
  startsAt?: string;

  @ApiProperty({ required: false, example: '2026-06-30' })
  @IsOptional()
  @IsDateString()
  expiresAt?: string;

  @ApiProperty({ required: false, enum: ['order', 'products', 'collections'] })
  @IsOptional()
  @IsEnum(['order', 'products', 'collections'])
  appliesTo?: 'order' | 'products' | 'collections';

  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsMongoId({ each: true })
  productIds?: string[];

  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsMongoId({ each: true })
  collectionIds?: string[];

  @ApiProperty({ required: false, description: 'Fixed amount on products: apply once per order instead of per item' })
  @IsOptional()
  @IsBoolean()
  oncePerOrder?: boolean;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  buyQuantity?: number | null;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  getQuantity?: number | null;

  @ApiProperty({ required: false, description: 'Percent off the items the customer gets (100 = free)' })
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(100)
  getDiscountPercent?: number;

  @ApiProperty({ required: false, enum: ['products', 'collections'] })
  @IsOptional()
  @IsEnum(['products', 'collections'])
  getAppliesTo?: 'products' | 'collections';

  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsMongoId({ each: true })
  getProductIds?: string[];

  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsMongoId({ each: true })
  getCollectionIds?: string[];

  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  maxUsesPerOrder?: number | null;

  @ApiProperty({ required: false, type: [String], description: 'Free shipping: ISO country codes (empty = all)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(250)
  @Matches(/^[A-Z]{2}$/, { each: true })
  shippingCountries?: string[];

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  maxShippingRate?: number | null;

  @ApiProperty({ required: false, description: 'Can be combined with other product discount codes' })
  @IsOptional()
  @IsBoolean()
  combinesWithProduct?: boolean;

  @ApiProperty({ required: false, description: 'Can be combined with other order discount codes' })
  @IsOptional()
  @IsBoolean()
  combinesWithOrder?: boolean;

  @ApiProperty({ required: false, description: 'Can be combined with other shipping discount codes' })
  @IsOptional()
  @IsBoolean()
  combinesWithShipping?: boolean;
}
