/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsOptional, IsDateString, IsEnum, ValidateNested, Matches, IsInt, Min, Max, IsBoolean, IsArray, ArrayMaxSize, IsObject, MaxLength, ValidateIf } from 'class-validator';
import { Type } from 'class-transformer';
import { InPersonAddressDto } from './create-service.dto';

const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

export class BookAppointmentDto {
  @ApiProperty({ description: 'BookableService _id to book' })
  @IsString()
  @IsNotEmpty()
  serviceId: string;

  @ApiProperty({ example: '2026-09-01', required: false, description: 'Not needed when departureId is given' })
  @ValidateIf((o) => !o.departureId)
  @IsDateString()
  date: string;

  @ApiProperty({ example: '10:00', required: false, description: 'Not needed when departureId is given' })
  @ValidateIf((o) => !o.departureId)
  @IsString()
  @Matches(HHMM_REGEX, { message: 'startTime must be in "HH:mm" 24h format' })
  startTime: string;

  // Not explicitly in the original spec's field list, but Booking.locationType
  // is a required schema field — defaults server-side to the service's first
  // supported location type when omitted (see BookingsService.book()).
  @ApiProperty({ required: false, enum: ['in_person', 'virtual', 'customer_address'] })
  @IsOptional()
  @IsEnum(['in_person', 'virtual', 'customer_address'])
  locationType?: string;

  @ApiProperty({ required: false, description: 'PackagePurchase _id to redeem a session from instead of paying' })
  @IsOptional()
  @IsString()
  packagePurchaseId?: string;

  @ApiProperty({ required: false, type: InPersonAddressDto, description: 'Required when locationType is "customer_address"' })
  @IsOptional()
  @ValidateNested()
  @Type(() => InPersonAddressDto)
  serviceAddress?: InPersonAddressDto;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  buyerNote?: string;

  @ApiProperty({ required: false, description: 'Staff member to book with; leave empty for anyone who is free' })
  @IsOptional()
  @IsString()
  providerId?: string;

  @ApiProperty({ required: false, description: 'Answers to the service questions, by question id' })
  @IsOptional()
  @IsObject()
  answers?: Record<string, string>;

  @ApiProperty({ required: false, description: 'Must be true when the service shows a cancellation policy' })
  @IsOptional()
  @IsBoolean()
  acceptPolicy?: boolean;

  @ApiProperty({ required: false, minimum: 1, maximum: 50 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  partySize?: number;

  @ApiProperty({ required: false, description: 'When the service has price options: [{ id, qty }]. The number of people is the sum of the quantities.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  options?: { id: string; qty: number }[];

  @ApiProperty({ required: false, description: 'For a service that sells seats on fixed dates: the date (departure) to book' })
  @IsOptional()
  @IsString()
  departureId?: string;

  @ApiProperty({ required: false, description: 'When the service asks about each person: one { questionId: answer } object per person, in order.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  people?: Record<string, string>[];

  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  addonIds?: string[];

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @ApiProperty({ required: false, type: [String], description: 'More services to book right after this one (pay-at-appointment services only, up to 3)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @IsString({ each: true })
  extraServiceIds?: string[];

  @ApiProperty({ required: false, description: 'A discount code or gift certificate' })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  couponCode?: string;

  @ApiProperty({ required: false, enum: ['week', 'biweek', 'month'], description: 'How often a repeating booking comes back (default every week)' })
  @IsOptional()
  @IsString()
  repeatEvery?: string;

  @ApiProperty({ required: false, description: 'When the service has room types: [{ id, qty }]' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(6)
  rooms?: { id: string; qty: number }[];

  @ApiProperty({ required: false, description: 'Code of the agent who brought this booking' })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  agentCode?: string;

  @ApiProperty({ required: false, minimum: 2, maximum: 12, description: 'Repeat every week for this many weeks (pay-at-appointment services only)' })
  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(12)
  repeatWeeks?: number;
}
