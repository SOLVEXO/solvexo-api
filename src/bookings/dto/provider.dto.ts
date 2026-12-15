/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsOptional, IsArray, IsEnum, ValidateNested, MaxLength, ArrayMaxSize, Matches, IsNumber, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';
import { WeeklyRuleDto, AvailabilityExceptionDto } from './update-availability.dto';

/** Create / update a staff member. Every field is optional here; the service demands a name on create. */
export class ProviderInputDto {
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(80) name?: string;

  @ApiProperty({ required: false, description: 'https photo address; empty string removes it' })
  @IsOptional() @IsString() @MaxLength(500) @Matches(/^(https:\/\/\S+)?$/, { message: 'image must be an https address' })
  image?: string;

  @ApiProperty({ required: false, type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) serviceIds?: string[];

  @ApiProperty({ required: false, type: [WeeklyRuleDto] })
  @IsOptional() @IsArray() @ArrayMaxSize(28) @ValidateNested({ each: true }) @Type(() => WeeklyRuleDto)
  weeklyRules?: WeeklyRuleDto[];

  @ApiProperty({ required: false, type: [AvailabilityExceptionDto] })
  @IsOptional() @IsArray() @ArrayMaxSize(400) @ValidateNested({ each: true }) @Type(() => AvailabilityExceptionDto)
  exceptions?: AvailabilityExceptionDto[];

  @ApiProperty({ required: false, description: 'Login-enabled staff member this person is; empty string unlinks' })
  @IsOptional() @IsString() @MaxLength(40) staffId?: string;

  @ApiProperty({ required: false, description: 'Percent of each completed appointment this person earns' }) @IsOptional() @IsNumber() @Min(0) @Max(100) commissionPercent?: number;

  @ApiProperty({ required: false, enum: ['active', 'inactive'] }) @IsOptional() @IsEnum(['active', 'inactive']) status?: string;
}
