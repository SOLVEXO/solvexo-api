/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsOptional, IsBoolean, IsIn, IsArray, MaxLength, Matches } from 'class-validator';
import { SEO_LIMITS } from '../seo-limits';

/**
 * Shared shape for editing the embedded `SeoMeta`/`StoreSeo` sub-document —
 * reused by admin (category override) and seller (product/store/page)
 * controllers alike, mirroring the schema shape in seo/schemas/seo-meta.schema.ts.
 */
export class UpdateSeoMetaDto {
  @ApiProperty({ required: false, maxLength: SEO_LIMITS.title.max })
  @IsOptional() @IsString() @MaxLength(SEO_LIMITS.title.max)
  metaTitle?: string;

  @ApiProperty({ required: false, maxLength: SEO_LIMITS.description.max })
  @IsOptional() @IsString() @MaxLength(SEO_LIMITS.description.max)
  metaDescription?: string;

  @ApiProperty({ required: false })
  @IsOptional() @IsString() @MaxLength(2048) @Matches(/^(https?:\/\/\S+)?$/i, { message: 'ogImage must be an https image address (a file link, not embedded image data).' })
  ogImage?: string;

  @ApiProperty({ required: false, maxLength: SEO_LIMITS.title.max })
  @IsOptional() @IsString() @MaxLength(SEO_LIMITS.title.max)
  ogTitle?: string;

  @ApiProperty({ required: false, maxLength: SEO_LIMITS.description.max })
  @IsOptional() @IsString() @MaxLength(SEO_LIMITS.description.max)
  ogDescription?: string;

  @ApiProperty({ required: false, enum: ['summary', 'summary_large_image'] })
  @IsOptional() @IsIn(['summary', 'summary_large_image'])
  twitterCard?: string;

  @ApiProperty({ required: false })
  @IsOptional() @IsString()
  canonicalUrlOverride?: string;

  @ApiProperty({ required: false })
  @IsOptional() @IsBoolean()
  noindex?: boolean;

  @ApiProperty({ required: false, type: [String] })
  @IsOptional() @IsArray()
  keywords?: string[];
}
