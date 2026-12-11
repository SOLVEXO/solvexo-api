/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsDateString, Matches, IsOptional, ValidateIf } from 'class-validator';

const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

export class RescheduleBookingDto {
  @ApiProperty({ example: '2026-09-02', required: false, description: 'Not needed when departureId is given' })
  @ValidateIf((o) => !o.departureId)
  @IsDateString()
  date: string;

  @ApiProperty({ example: '14:00', required: false, description: 'Not needed when departureId is given' })
  @ValidateIf((o) => !o.departureId)
  @IsString()
  @Matches(HHMM_REGEX, { message: 'startTime must be in "HH:mm" 24h format' })
  startTime: string;

  @ApiProperty({ required: false, description: 'Move a trip / class booking to another date of the same service' })
  @IsOptional()
  @IsString()
  departureId?: string;
}
