import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsNumber, Min, IsIn, IsBoolean, Matches } from 'class-validator';

export class UpdateEarningRulesDto {
  @ApiProperty({ required: false, description: 'Points earned per $1 spent' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  pointsPerDollar?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  pointsPerReview?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  pointsPerReferral?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  pointsPerSignup?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  referralFriendDiscount?: number;

  @ApiProperty({ required: false, enum: ['fixed_discount', 'percentage_discount'] })
  @IsOptional()
  @IsIn(['fixed_discount', 'percentage_discount'])
  referralFriendDiscountType?: 'fixed_discount' | 'percentage_discount';

  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  showRewardsButton?: boolean;

  @ApiProperty({ required: false, enum: ['left', 'right'] })
  @IsOptional()
  @IsIn(['left', 'right'])
  rewardsButtonPosition?: 'left' | 'right';

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  socialFollowPoints?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @Matches(/^(https:\/\/\S{3,200})?$/, { message: 'Instagram link must start with https://' })
  instagramUrl?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @Matches(/^(https:\/\/\S{3,200})?$/, { message: 'Facebook link must start with https://' })
  facebookUrl?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @Matches(/^(https:\/\/\S{3,200})?$/, { message: 'TikTok link must start with https://' })
  tiktokUrl?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  birthdayBonusPoints?: number;
}
