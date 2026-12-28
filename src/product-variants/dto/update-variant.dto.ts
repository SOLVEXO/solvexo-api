import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { VariantOptionDto } from './create-variant.dto';

export class UpdateVariantDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  price?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  compareAtPrice?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(6)
  @ValidateNested({ each: true })
  @Type(() => VariantOptionDto)
  options?: VariantOptionDto[];

  @IsOptional()
  @IsNumber()
  @Min(0)
  stock?: number;

  /** Stock the editor showed when `stock` was typed; the write is refused if it no longer matches. */
  @IsOptional()
  @IsNumber()
  expectedStock?: number;

  @IsOptional()
  @IsBoolean()
  unlimitedStock?: boolean;

  @IsOptional()
  @IsString()
  shippingWeight?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  length?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  width?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  height?: number | null;

  @IsOptional()
  @IsString()
  @Matches(/^([A-Za-z]{2})?$/, { message: 'countryOfOrigin must be a 2-letter ISO country code' })
  countryOfOrigin?: string | null;

  @IsOptional()
  @IsString()
  @Matches(/^(\d{6,10}|\d[\d.]{4,12}\d)?$/, { message: 'hsCode must be 6 to 10 digits (dots allowed)' })
  hsCode?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  customsDescription?: string | null;

  @IsOptional()
  @IsBoolean()
  taxable?: boolean;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  images?: string[];

  @IsOptional()
  @IsString()
  videoUrl?: string;

  @IsOptional()
  @IsString()
  sku?: string;

  @IsOptional()
  @IsString()
  barcode?: string;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  reorderPoint?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  costPrice?: number;

  @IsOptional()
  @IsBoolean()
  allowBackorder?: boolean;

  @IsOptional()
  @IsBoolean()
  trackLots?: boolean;

  @IsOptional()
  @IsBoolean()
  trackSerials?: boolean;
}

