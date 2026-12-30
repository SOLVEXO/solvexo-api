/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsNumber, IsArray, ValidateNested, Min, Max, IsInt, IsOptional } from 'class-validator';
import { Type } from 'class-transformer';

export class TierDto {
  @ApiProperty({ example: 'Gold' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({ example: 500 })
  @IsNumber()
  @Min(0)
  minPoints: number;

  @ApiProperty({ type: [String], required: false })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  benefits?: string[];

  @ApiProperty({ required: false, example: 1.5 })
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(10)
  pointsMultiplier?: number;

  @ApiProperty({ required: false, example: 100 })
  @IsOptional()
  @IsInt()
  @Min(0)
  entryBonusPoints?: number;
}

export class UpdateTiersDto {
  @ApiProperty({ type: [TierDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TierDto)
  tiers: TierDto[];
}
