import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsMongoId,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { SEO_LIMITS } from '../seo-limits';

export const BULK_SEO_TYPES = ['product', 'collection', 'category', 'page'] as const;
export type BulkSeoType = (typeof BULK_SEO_TYPES)[number];

export class BulkSeoItemDto {
  @IsIn(BULK_SEO_TYPES)
  type: BulkSeoType;

  @IsMongoId()
  id: string;

  @IsOptional() @IsString() @MaxLength(SEO_LIMITS.title.max)
  metaTitle?: string;

  @IsOptional() @IsString() @MaxLength(SEO_LIMITS.description.max)
  metaDescription?: string;

  /** Products only. */
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(80, { each: true })
  keywords?: string[];

  @IsOptional() @IsBoolean()
  noindex?: boolean;
}

export class BulkSeoSaveDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => BulkSeoItemDto)
  items: BulkSeoItemDto[];
}
