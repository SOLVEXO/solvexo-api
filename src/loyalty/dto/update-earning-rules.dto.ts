import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsNumber, Min, IsIn } from 'class-validator';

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
  @IsNumber()
  @Min(0)
  birthdayBonusPoints?: number;
}
