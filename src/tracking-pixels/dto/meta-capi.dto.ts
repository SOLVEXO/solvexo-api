/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

/** Seller settings. Every field is optional; an empty accessToken keeps the saved one. */
export class UpdateMetaCapiDto {
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(700) accessToken?: string;
  @ApiProperty({ required: false, description: 'Meta "Test events" code. Empty clears it.' }) @IsOptional() @IsString() @MaxLength(60) testEventCode?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() enabled?: boolean;
}

/** TikTok Events API seller settings. Every field is optional; an empty accessToken keeps the saved one. */
export class UpdateTikTokEventsDto {
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(700) accessToken?: string;
  @ApiProperty({ required: false, description: 'TikTok "Test events" code. Empty clears it.' }) @IsOptional() @IsString() @MaxLength(60) testEventCode?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() enabled?: boolean;
}

/** What the buyer's browser sends right after the TikTok pixel Purchase. Amounts and customer details come from the order, not from here. */
export class ReportTikTokPurchaseDto {
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(5) @IsString({ each: true }) @MaxLength(40, { each: true }) orderIds: string[];
  @ApiProperty() @IsString() @MaxLength(200) eventId: string;
  @ApiProperty() @IsString() @MaxLength(2000) sourceUrl: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(200) ttp?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(300) ttclid?: string;
}

/** Google enhanced conversions: the browser asks for the buyer's own details of these orders to attach to the Google Ads conversion. */
export class GoogleEnhancedDataDto {
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(5) @IsString({ each: true }) @MaxLength(40, { each: true }) orderIds: string[];
}

/** What the buyer's browser sends right after the pixel Purchase. Amounts and customer details are NOT in it: the server reads them from the order. */
export class ReportMetaPurchaseDto {
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(5) @IsString({ each: true }) @MaxLength(40, { each: true }) orderIds: string[];
  @ApiProperty() @IsString() @MaxLength(200) eventId: string;
  @ApiProperty() @IsString() @MaxLength(2000) sourceUrl: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(100) fbp?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(400) fbc?: string;
}
