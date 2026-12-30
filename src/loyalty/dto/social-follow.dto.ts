import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';

export class SocialFollowDto {
  @ApiProperty({ enum: ['instagram', 'facebook', 'tiktok'] })
  @IsIn(['instagram', 'facebook', 'tiktok'])
  network: 'instagram' | 'facebook' | 'tiktok';
}
