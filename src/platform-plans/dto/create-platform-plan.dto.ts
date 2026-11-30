/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import {
  IsString, IsNotEmpty, IsOptional, IsNumber, IsBoolean,
  IsArray, Min, ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { PlatformPlanLimitsDto } from './platform-plan-limits.dto';

export class CreatePlatformPlanDto {
  @ApiProperty({ example: 'Professional' })
  @IsString() @IsNotEmpty()
  name: string;

  @ApiProperty({ required: false })
  @IsOptional() @IsString()
  description?: string;

  @ApiProperty({ required: false, example: 'Popular' })
  @IsOptional() @IsString()
  badge?: string;

  @ApiProperty({ required: false, default: 0 })
  @IsOptional() @Type(() => Number) @IsNumber()
  sortOrder?: number;

  @ApiProperty({ required: false, default: true, description: 'Show this plan on the public pricing page. Set false for a negotiated/legacy plan an admin still wants assignable but not self-serve.' })
  @IsOptional() @IsBoolean()
  isPubliclyVisible?: boolean;

  @ApiProperty({ required: false, default: false })
  @IsOptional() @IsBoolean()
  isFree?: boolean;

  @ApiProperty({ required: false, default: false, description: 'Enterprise-style "Contact Sales" — no self-serve checkout' })
  @IsOptional() @IsBoolean()
  isCustomPricing?: boolean;

  @ApiProperty({ required: false })
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0)
  monthlyPriceUSD?: number;

  @ApiProperty({ required: false })
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0)
  yearlyPriceUSD?: number;

  @ApiProperty({ required: false, default: 0, description: 'Days of free trial a new store gets when it starts on this plan (0 = this plan has no trial of its own; the store gets the Basic trial instead).' })
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0)
  trialDays?: number;

  @ApiProperty({ required: false, type: [String] })
  @IsOptional() @IsArray() @IsString({ each: true })
  featureBullets?: string[];

  @ApiProperty({ required: false, default: false, description: 'Shopify-style "$1/mo for 3 months, then full price" — monthly billing only.' })
  @IsOptional() @IsBoolean()
  introOfferEnabled?: boolean;

  @ApiProperty({ required: false, description: 'The discounted monthly price during the intro period — required if introOfferEnabled.' })
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0)
  introPriceUSD?: number;

  @ApiProperty({ required: false, description: 'Whole months the intro price lasts before reverting to monthlyPriceUSD — required if introOfferEnabled.' })
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1)
  introDurationCycles?: number;

  @ApiProperty({ required: false, nullable: true, description: '"Was" monthly price shown crossed out on the pricing page. Display only; null removes it. Must be higher than monthlyPriceUSD.' })
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0)
  compareAtMonthlyPriceUSD?: number | null;

  @ApiProperty({ required: false, nullable: true, description: '"Was" yearly price shown crossed out on the pricing page. Display only; null removes it. Must be higher than yearlyPriceUSD.' })
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0)
  compareAtYearlyPriceUSD?: number | null;

  @ApiProperty({ required: false, default: 3, description: 'Days a locked/trial-ended store on this plan stays browsable before its storefront is hidden from buyers. Checkout is blocked immediately regardless of this — see expireGracePeriods().' })
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0)
  gracePeriodDays?: number;

  @ApiProperty({ type: PlatformPlanLimitsDto })
  @ValidateNested()
  @Type(() => PlatformPlanLimitsDto)
  limits: PlatformPlanLimitsDto;
}
