import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsOptional, IsInt, Min, Max } from 'class-validator';

export class RedeemRewardDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  rewardId: string;

  /** Only for "choose your amount" rewards: how many steps of points to spend. */
  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  steps?: number;
}
