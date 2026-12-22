/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsOptional, IsBoolean } from 'class-validator';

export class BulkApplyProductTemplateDto {
  @ApiProperty({ required: false, example: '{{productName}} | My Store' })
  @IsOptional() @IsString()
  titleTemplate?: string;

  @ApiProperty({ required: false })
  @IsOptional() @IsString()
  descriptionTemplate?: string;

  @ApiProperty({ required: false, description: 'Limit to products in this category' })
  @IsOptional() @IsString()
  categoryId?: string;

  @ApiProperty({ required: false, description: 'Older name of the opposite of `overwrite`: false = replace text the seller already wrote. Default (not sent) keeps written text.' })
  @IsOptional() @IsBoolean()
  onlyMissing?: boolean;

  @ApiProperty({ required: false, description: 'Replace a title / description the seller already wrote. Default false: only empty fields are filled.' })
  @IsOptional() @IsBoolean()
  overwrite?: boolean;

  @ApiProperty({ required: false, description: 'Only show what would change; nothing is saved.' })
  @IsOptional() @IsBoolean()
  dryRun?: boolean;
}
