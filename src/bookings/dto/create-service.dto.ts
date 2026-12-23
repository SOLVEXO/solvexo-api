/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import {
  IsString, IsNotEmpty, IsOptional, IsNumber, IsInt,
  IsPositive, Min, Max, IsArray, IsEnum, IsIn, ValidateNested, ArrayMaxSize, MaxLength,
} from 'class-validator';
import { Type } from 'class-transformer';

export class InPersonAddressDto {
  @ApiProperty({ example: '123 Main St' })
  @IsString()
  @IsNotEmpty()
  addressLine1: string;

  @ApiProperty({ example: 'Karachi' })
  @IsString()
  @IsNotEmpty()
  city: string;

  @ApiProperty({ example: '+92 300 1234567' })
  @IsString()
  @IsNotEmpty()
  phone: string;
}

export class CreateServiceDto {
  @ApiProperty({ example: '60-Minute Consultation' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ required: false, type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  images?: string[];

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  categoryId?: string;

  @ApiProperty({ example: 60, description: 'Length of one appointment slot, in minutes' })
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  durationMinutes: number;

  @ApiProperty({ example: 49.99 })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  price: number;

  @ApiProperty({ required: false, default: 'USD' })
  @IsOptional()
  @IsString()
  currency?: string;

  @ApiProperty({ required: false, default: 1, description: 'How many buyers can book the same time slot' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  capacityPerSlot?: number;

  @ApiProperty({ required: false, default: 24 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  cancellationWindowHours?: number;

  @ApiProperty({ type: [String], enum: ['in_person', 'virtual', 'customer_address'] })
  @IsArray()
  @IsEnum(['in_person', 'virtual', 'customer_address'], { each: true })
  locationTypes: string[];

  @ApiProperty({ required: false, type: InPersonAddressDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => InPersonAddressDto)
  inPersonAddress?: InPersonAddressDto;

  @ApiProperty({ required: false, enum: ['online', 'pay_later'], description: 'online = card at booking (Stripe Connect), pay_later = the seller collects the price at the appointment' })
  @IsOptional()
  @IsEnum(['online', 'pay_later'])
  paymentMode?: string;

  @ApiProperty({ required: false, minimum: 0, maximum: 72, description: 'Hours before the appointment to remind the customer (0 = no reminder)' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(72)
  reminderHours?: number;

  @ApiProperty({ required: false, minimum: 0, maximum: 120, description: 'Free minutes left after every appointment (cleaning, travel)' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(120)
  bufferMinutes?: number;

  @ApiProperty({ required: false, description: 'Areas the team travels to: [{ name, places, travelFee }]' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  serviceAreas?: any[];

  @ApiProperty({ required: false, minimum: 0, maximum: 480 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(480)
  arrivalWindowMinutes?: number;

  @ApiProperty({ required: false, enum: ['first', 'round_robin'] })
  @IsOptional()
  assignment?: string;

  @ApiProperty({ required: false, minimum: 1, maximum: 4 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(4)
  providersPerBooking?: number;

  @ApiProperty({ required: false, description: 'A fixed https video-call link for online bookings' })
  @IsOptional()
  meetingUrl?: string;

  @ApiProperty({ required: false, minimum: 0, maximum: 180, description: 'Travel minutes added after each visit at the customer address' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(180)
  travelMinutes?: number;

  @ApiProperty({ required: false, type: [String], description: 'Rooms / equipment this service needs' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  resourceIds?: string[];

  @ApiProperty({ required: false, minimum: 0, maximum: 720, description: 'Customers must book at least this many hours ahead' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(720)
  minNoticeHours?: number;

  @ApiProperty({ required: false, minimum: 1, maximum: 365, description: 'Customers can book at most this many days ahead' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  maxAdvanceDays?: number;

  @ApiProperty({ required: false, minimum: 0, maximum: 90, description: 'Percent charged by card when booking (0 = the full price). Only for card-paid services' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(90)
  depositPercent?: number;

  @ApiProperty({ required: false, minimum: 1, maximum: 168, description: 'Hours seats stay held while an advance paid by transfer has not arrived (default 24)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(168)
  advanceHoldHours?: number;

  @ApiProperty({ required: false, minimum: 0, maximum: 60, description: 'The rest of the price is due this many days before the start (0 = pay at the appointment)' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(60)
  balanceDueDaysBefore?: number;

  @ApiProperty({ required: false, description: 'Cancellation tiers (max 5): [{ withinHours, chargePercent }]. Empty = the older window and fee settings' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  cancellationTiers?: any[];

  @ApiProperty({ required: false, description: 'Price rules (max 10): weekend / season / time of day / last-minute surcharges or discounts' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  priceRules?: any[];

  @ApiProperty({ required: false, description: 'Itinerary days [{ title, text }] (max 30)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  itinerary?: any[];

  @ApiProperty({ required: false, type: [String], description: 'What the price includes (max 20)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  included?: string[];

  @ApiProperty({ required: false, type: [String], description: 'What the price does not include (max 20)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  excluded?: string[];

  @ApiProperty({ required: false, description: 'Questions asked while booking (max 8)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  questions?: any[];

  @ApiProperty({ required: false, description: 'Paid extras (max 10)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  addons?: any[];

  @ApiProperty({ required: false, description: 'Questions asked about each person on the booking (max 8)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  personQuestions?: any[];

@ApiProperty({ required: false, enum: ['slots', 'departures', 'rental'], description: 'slots = customer picks a free time; departures = customer books seats on a fixed date the seller added; rental = customer takes an item for several days' })
  @IsOptional()
  @IsIn(['slots', 'departures', 'rental'])
  bookingMode?: string;

  @ApiProperty({ required: false }) @IsOptional() rentalUnits?: number;
  @ApiProperty({ required: false }) @IsOptional() rentalMinDays?: number;
  @ApiProperty({ required: false }) @IsOptional() rentalMaxDays?: number;
  @ApiProperty({ required: false }) @IsOptional() rentalDeposit?: number;

  @ApiProperty({ required: false, description: 'Named prices the customer picks a quantity of, e.g. Adult / Child (max 8)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  priceOptions?: any[];

  @ApiProperty({ required: false, description: 'Room types: [{ name, capacity, extra }]' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(6)
  roomTypes?: any[];

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  cancellationPolicy?: string;

  @ApiProperty({ required: false, enum: ['block', 'allow'] })
  @IsOptional()
  @IsEnum(['block', 'allow'])
  lateCancelPolicy?: string;

  @ApiProperty({ required: false, minimum: 0, maximum: 100, description: 'Percent of the price owed after a no-show or late cancel' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  noShowFeePercent?: number;

  @ApiProperty({ required: false, minimum: 1, maximum: 50, description: 'How many people one booking may cover' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  maxPartySize?: number;

  @ApiProperty({ required: false, enum: ['active', 'inactive', 'draft'] })
  @IsOptional()
  @IsEnum(['active', 'inactive', 'draft'])
  status?: string;
}
