import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsInt, Min } from 'class-validator';

export class UpdateProgramDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  isEnabled?: boolean;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsInt()
  @Min(1, { message: 'Points expiry must be at least 1 month. Leave it empty so points never expire.' })
  pointsExpiryMonths?: number;
}
