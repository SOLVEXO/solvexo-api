/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, Matches, MaxLength, Validate, ValidatorConstraint, ValidatorConstraintInterface } from 'class-validator';

const HEX_COLOR = /^#[0-9a-fA-F]{3,8}$/;
const EXTRA_KEY = /^[a-zA-Z][a-zA-Z0-9]{0,39}$/;

@ValidatorConstraint({ name: 'extraColors', async: false })
class ExtraColorsConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (value === null || value === undefined) return true;
    if (typeof value !== 'object' || Array.isArray(value)) return false;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 60) return false;
    return entries.every(([k, v]) => EXTRA_KEY.test(k) && typeof v === 'string' && HEX_COLOR.test(v));
  }
  defaultMessage(): string {
    return 'extra must be an object of up to 60 simple keys with hex colour values';
  }
}

export class CreateColorSchemeDto {
  @ApiProperty() @IsString() @MaxLength(40)
  name: string;

  @ApiProperty() @IsString() @Matches(HEX_COLOR, { message: 'bgColor must be a hex color' })
  bgColor: string;

  @ApiProperty() @IsString() @Matches(HEX_COLOR, { message: 'textColor must be a hex color' })
  textColor: string;

  @ApiProperty() @IsString() @Matches(HEX_COLOR, { message: 'primaryColor must be a hex color' })
  primaryColor: string;

  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @Matches(HEX_COLOR, { message: 'mutedColor must be a hex color' })
  mutedColor?: string | null;

  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @Matches(HEX_COLOR, { message: 'borderColor must be a hex color' })
  borderColor?: string | null;

  @ApiProperty({ required: false, nullable: true }) @IsOptional() @IsString() @Matches(HEX_COLOR, { message: 'saleColor must be a hex color' })
  saleColor?: string | null;

  /** Extra colour roles (key -> hex). Max 60 keys, simple camelCase keys, hex values only. */
  @ApiProperty({ required: false, nullable: true }) @IsOptional() @Validate(ExtraColorsConstraint)
  extra?: Record<string, string> | null;
}
