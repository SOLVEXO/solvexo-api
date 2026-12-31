import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';

export class ShippingEstimateLineDto {
  @IsString() @IsNotEmpty() @MaxLength(64)
  variantId: string;

  @IsInt() @Min(1) @Max(999)
  quantity: number;
}

export class ShippingEstimateDto {
  @IsString() @IsNotEmpty() @MaxLength(64)
  storeId: string;

  @IsString() @IsNotEmpty() @MaxLength(60)
  country: string;

  @IsOptional() @IsString() @MaxLength(80)
  state?: string;

  @IsOptional() @IsString() @MaxLength(80)
  city?: string;

  @IsOptional() @IsString() @MaxLength(20)
  zip?: string;

  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => ShippingEstimateLineDto)
  lines: ShippingEstimateLineDto[];
}
