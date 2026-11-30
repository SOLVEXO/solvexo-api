/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches } from 'class-validator';

export class MergeCustomersDto {
  /** The customer that stays. */
  @ApiProperty()
  @IsString()
  @Matches(/^[a-f0-9]{24}$/i, { message: 'primaryId must be a customer id' })
  primaryId: string;

  /** The customer that is merged into `primaryId` (its orders, tags and notes move over; it is archived). */
  @ApiProperty()
  @IsString()
  @Matches(/^[a-f0-9]{24}$/i, { message: 'secondaryId must be a customer id' })
  secondaryId: string;
}
