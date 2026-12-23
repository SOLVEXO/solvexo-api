/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength, IsNumber, Min, Max, IsIn } from 'class-validator';

export class AgentInputDto {
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(100) name?: string;
  @ApiProperty({ required: false, description: '4-16 letters or digits. Made from the name when empty.' }) @IsOptional() @IsString() @MaxLength(30) code?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsNumber() @Min(0) @Max(100) commissionPercent?: number;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(200) email?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(30) phone?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(500) note?: string;
  @ApiProperty({ required: false, enum: ['active', 'inactive'] }) @IsOptional() @IsIn(['active', 'inactive']) status?: string;
}
