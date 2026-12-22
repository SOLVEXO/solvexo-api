/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { UpdateSeoMetaDto } from './update-seo-meta.dto';

/** The seller's product SEO form: the shared meta fields plus the page address (URL handle). */
export class UpdateProductSeoDto extends UpdateSeoMetaDto {
  @ApiProperty({ required: false, maxLength: 120, description: 'The page address part (/product/<handle>). Changing it keeps the old link working with a 301 redirect.' })
  @IsOptional() @IsString() @MaxLength(120)
  urlHandle?: string;
}
