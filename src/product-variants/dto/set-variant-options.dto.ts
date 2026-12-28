import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsMongoId,
  ValidateNested,
} from 'class-validator';
import { VariantOptionDto } from './create-variant.dto';

export class VariantOptionsAssignmentDto {
  @IsMongoId()
  variantId: string;

  @IsArray()
  @ArrayMaxSize(6)
  @ValidateNested({ each: true })
  @Type(() => VariantOptionDto)
  options: VariantOptionDto[];
}

/** The variants to KEEP and their new options; every other active variant of the product is removed. */
export class SetVariantOptionsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(250)
  @ValidateNested({ each: true })
  @Type(() => VariantOptionsAssignmentDto)
  variants: VariantOptionsAssignmentDto[];
}
