/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsOptional, IsDateString, IsEnum, ValidateNested, Matches, IsInt, Min, Max, IsBoolean, IsArray, ArrayMaxSize, IsObject, MaxLength } from 'class-validator';
import { Type } from 'class-transformer';
import { InPersonAddressDto } from './create-service.dto';

const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** The owner books a client who phoned or walked in. */
export class SellerCreateBookingDto {
  @ApiProperty() @IsString() @IsNotEmpty() serviceId: string;
  @ApiProperty({ example: '2026-09-01' }) @IsDateString() date: string;
  @ApiProperty({ example: '10:00' }) @IsString() @Matches(HHMM_REGEX, { message: 'startTime must be in "HH:mm" 24h format' }) startTime: string;

  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(100) customerName: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(200) customerEmail?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(30) customerPhone?: string;

  @ApiProperty({ required: false }) @IsOptional() @IsString() providerId?: string;
  @ApiProperty({ required: false, enum: ['in_person', 'virtual', 'customer_address'] }) @IsOptional() @IsEnum(['in_person', 'virtual', 'customer_address']) locationType?: string;
  @ApiProperty({ required: false, type: InPersonAddressDto }) @IsOptional() @ValidateNested() @Type(() => InPersonAddressDto) serviceAddress?: InPersonAddressDto;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(500) note?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsInt() @Min(1) @Max(50) partySize?: number;
  @ApiProperty({ required: false, description: 'When the service has price options: [{ id, qty }]' }) @IsOptional() @IsArray() @ArrayMaxSize(8) options?: { id: string; qty: number }[];
  @ApiProperty({ required: false, description: 'One { questionId: answer } object per person' }) @IsOptional() @IsArray() @ArrayMaxSize(50) people?: Record<string, string>[];
  @ApiProperty({ required: false, type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(10) @IsString({ each: true }) addonIds?: string[];
  @ApiProperty({ required: false }) @IsOptional() @IsObject() answers?: Record<string, string>;
  @ApiProperty({ required: false, description: 'true when the client already paid in full' }) @IsOptional() @IsBoolean() paid?: boolean;
  @ApiProperty({ required: false, minimum: 2, maximum: 12 }) @IsOptional() @IsInt() @Min(2) @Max(12) repeatWeeks?: number;
  @ApiProperty({ required: false, description: 'A discount code or gift certificate' }) @IsOptional() @IsString() @MaxLength(30) couponCode?: string;
  @ApiProperty({ required: false, enum: ['week', 'biweek', 'month'] }) @IsOptional() @IsString() repeatEvery?: string;
  @ApiProperty({ required: false, description: 'Room types: [{ id, qty }]' }) @IsOptional() @IsArray() @ArrayMaxSize(6) rooms?: { id: string; qty: number }[];
  @ApiProperty({ required: false, description: 'Code of the agent who brought this client' }) @IsOptional() @IsString() @MaxLength(30) agentCode?: string;
}
