/* eslint-disable prettier/prettier */
import { IsIn, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { CAMPAIGN_CHANNELS, type CampaignChannel } from '../schemas/marketing-campaign.schema';

// UTM values travel in URLs: letters, digits, dash, underscore, dot only.
const UTM = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CODE = /^[A-Za-z0-9_-]{1,40}$/;

export class CreateMarketingCampaignDto {
  @IsString() @IsNotEmpty() @MaxLength(120) name: string;
  @IsOptional() @IsIn(CAMPAIGN_CHANNELS as unknown as string[]) channel?: CampaignChannel;
  /** Left out = made from the name. */
  @IsOptional() @Matches(UTM, { message: 'Campaign tag can only use letters, numbers, dash, underscore and dot' }) utmCampaign?: string;
  @IsOptional() @Matches(UTM, { message: 'Source can only use letters, numbers, dash, underscore and dot' }) utmSource?: string | null;
  @IsOptional() @Matches(UTM, { message: 'Medium can only use letters, numbers, dash, underscore and dot' }) utmMedium?: string | null;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
  @IsOptional() @Matches(DATE, { message: 'Start date must look like 2026-01-31' }) startsOn?: string | null;
  @IsOptional() @Matches(DATE, { message: 'End date must look like 2026-01-31' }) endsOn?: string | null;
  @IsOptional() @IsNumber() @Min(0) @Max(1_000_000_000) budget?: number | null;
  @IsOptional() @Matches(CODE, { message: 'That is not a discount code' }) discountCode?: string | null;
}

export class UpdateMarketingCampaignDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(120) name?: string;
  @IsOptional() @IsIn(CAMPAIGN_CHANNELS as unknown as string[]) channel?: CampaignChannel;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
  @IsOptional() @Matches(DATE, { message: 'Start date must look like 2026-01-31' }) startsOn?: string | null;
  @IsOptional() @Matches(DATE, { message: 'End date must look like 2026-01-31' }) endsOn?: string | null;
  @IsOptional() @IsNumber() @Min(0) @Max(1_000_000_000) budget?: number | null;
  @IsOptional() @Matches(CODE, { message: 'That is not a discount code' }) discountCode?: string | null;
  @IsOptional() @IsIn(['active', 'archived']) status?: 'active' | 'archived';
}
