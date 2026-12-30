import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class ClaimReferralDto {
  @ApiProperty({ example: '9F2A11BC' })
  @IsString()
  @MinLength(4)
  @MaxLength(32)
  code: string;
}
