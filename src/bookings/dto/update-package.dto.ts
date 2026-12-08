/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsOptional, IsNumber, IsInt, IsPositive, IsEnum, IsIn } from 'class-validator';
import { Type } from 'class-transformer';

export class UpdatePackageDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  sessionsCount?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @IsPositive()
  price?: number;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  currency?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  validityDays?: number;

  @ApiProperty({ required: false, enum: ['active', 'archived'] })
  @IsOptional()
  @IsEnum(['active', 'archived'])
  status?: string;

  @ApiProperty({ required: false, enum: ['online', 'pay_later'] })
  @IsOptional()
  @IsIn(['online', 'pay_later'])
  paymentMode?: 'online' | 'pay_later';
}
