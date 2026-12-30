/* eslint-disable prettier/prettier */
import { Type } from 'class-transformer';
import {
  IsArray, IsBoolean, IsIn, IsNotEmpty, IsNumber, IsOptional, IsString, MaxLength, Min, ValidateIf, ValidateNested,
} from 'class-validator';
import { DraftOrderShippingAddressDto } from './create-draft-order.dto';

class DraftOrderItemDto {
  // A custom item (Shopify "Add custom item") is not a catalog product: it carries its own name and price.
  @IsOptional() @IsBoolean()
  custom?: boolean;

  @ValidateIf((o) => !o.custom) @IsString() @IsNotEmpty()
  productId?: string;

  @ValidateIf((o) => !o.custom) @IsString() @IsNotEmpty()
  variantId?: string;

  @ValidateIf((o) => !!o.custom) @IsString() @IsNotEmpty() @MaxLength(255)
  name?: string;

  @IsOptional() @IsBoolean()
  taxable?: boolean;

  @IsOptional() @IsBoolean()
  requiresShipping?: boolean;

  @IsNumber() @Min(1)
  quantity: number;

  @IsOptional() @IsNumber() @Min(0)
  unitPrice?: number;
}

export class UpdateDraftOrderDto {
  @IsOptional() @IsString()
  customerId?: string;

  @IsOptional() @IsString()
  customerName?: string;

  @IsOptional() @IsString()
  customerEmail?: string;

  @IsOptional() @IsString()
  customerPhone?: string;

  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => DraftOrderItemDto)
  items?: DraftOrderItemDto[];

  @IsOptional() @IsIn(['percentage', 'fixed'])
  discountType?: 'percentage' | 'fixed';

  @IsOptional() @IsNumber() @Min(0)
  discountValue?: number;

  @IsOptional() @IsNumber() @Min(0)
  shippingAmount?: number;

  @IsOptional() @IsNumber() @Min(0)
  taxAmount?: number;

  @IsOptional() @IsBoolean()
  autoTax?: boolean;

  @IsOptional() @IsString()
  notes?: string;

  @IsOptional() @ValidateNested() @Type(() => DraftOrderShippingAddressDto)
  shippingAddress?: DraftOrderShippingAddressDto;

  @IsOptional() @IsIn(['due_on_receipt', 'net_15', 'net_30', 'net_60'])
  paymentTerms?: 'due_on_receipt' | 'net_15' | 'net_30' | 'net_60';
}
