/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsDateString, IsIn, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class CouponInputDto {
  @ApiProperty({ required: false, enum: ['percent', 'fixed', 'certificate'] }) @IsOptional() @IsIn(['percent', 'fixed', 'certificate']) kind?: string;
  @ApiProperty({ required: false, description: 'Letters and digits. Made for you when empty.' }) @IsOptional() @IsString() @MaxLength(30) code?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsNumber() @Min(0) @Max(10_000_000) value?: number;
  @ApiProperty({ required: false }) @IsOptional() @IsNumber() @Min(0) minPrice?: number;
  @ApiProperty({ required: false, type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) serviceIds?: string[];
  @ApiProperty({ required: false }) @IsOptional() @IsNumber() @Min(0) maxUses?: number;
  @ApiProperty({ required: false }) @IsOptional() @IsDateString() startsAt?: string | null;
  @ApiProperty({ required: false }) @IsOptional() @IsDateString() endsAt?: string | null;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(300) note?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(200) recipientEmail?: string;
  @ApiProperty({ required: false, enum: ['active', 'inactive'] }) @IsOptional() @IsIn(['active', 'inactive']) status?: string;
}
