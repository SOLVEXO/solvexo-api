/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsInt, IsOptional, IsString, Max, MaxLength, Min, ArrayMaxSize } from 'class-validator';

/** What a visitor sends from the review-link form. Every value is checked again against the seller's own form settings. */
export class SubmitLinkReviewDto {
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(80)
  name?: string;

  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(130)
  contact?: string;

  @ApiProperty({ minimum: 1, maximum: 5 }) @Type(() => Number) @IsInt() @Min(1) @Max(5)
  rating: number;

  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(2100)
  comment?: string;

  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(40)
  productId?: string;

  @ApiProperty({ required: false, type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(6) @IsString({ each: true })
  media?: string[];

  @ApiProperty({ required: false }) @IsOptional() @IsArray() @ArrayMaxSize(20)
  answers?: { questionId: string; value: string }[];

  /** The link made for one order (`?o=` on the review page). */
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(600)
  orderToken?: string;

  /** The Review form section the visitor used: the seller may have built its fields there. */
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(40)
  sectionId?: string;

  /** Honeypot: real visitors never see this field, bots fill it. */
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(200)
  website?: string;
}

export class SetReviewVisibilityDto {
  @ApiProperty() @IsBoolean()
  showOnSite: boolean;
}
