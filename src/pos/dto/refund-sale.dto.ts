/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import {
  IsArray, IsBoolean, IsIn, IsNumber, IsOptional, IsString, MaxLength, Min, ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class RefundItemDto {
  @ApiProperty({ example: '664saleitem1', description: 'The _id of the SaleItem subdocument' })
  @IsOptional()
  @IsString()
  saleItemId?: string;

  @ApiProperty({ required: false, description: 'L2.1 (offline exchange): the 0-based line of the sale, used when the client only knows the sale by its idempotency key (no item ids). Needs the exchange route.' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  lineIndex?: number;

  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  qty: number;

  @ApiProperty({ required: false, default: true, description: 'G2.5: put these units back in stock? false needs `restockReason` (damaged, opened…)' })
  @IsOptional()
  @IsBoolean()
  restock?: boolean;

  @ApiProperty({ required: false, description: 'why the returned units are NOT going back on the shelf' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  restockReason?: string;
}

export class RefundSaleDto {
  @ApiProperty({ type: [RefundItemDto], required: false, description: 'Omit for full refund' })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => RefundItemDto)
  items?: RefundItemDto[];

  @ApiProperty({ required: false, description: 'Why the refund is being made (optional; recorded on the refund record)' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;

  @ApiProperty({ required: false, description: 'G2.7: the register of the till doing the return (its open shift pays a cash refund). Defaults to the register the sale was made on.' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  registerId?: string;

  @ApiProperty({ required: false, enum: ['original', 'store_credit', 'cash'], description: 'G3.3 (D3): where the money goes. `store_credit` turns the cash / card / other part of the refund into store credit for the sale\'s customer (needs a customer on the sale; above the store\'s limit a manager must approve). `cash` (inside an exchange only): the real-money part is paid out of the drawer. Digital (QR) parts always go back through the provider; a part that was PAID with store credit always goes back to credit.' })
  @IsOptional()
  @IsIn(['original', 'store_credit', 'cash'])
  refundTo?: 'original' | 'store_credit' | 'cash';

  @ApiProperty({ required: false, default: true, description: 'G2.5: did the customer bring the original receipt? false makes the return need a manager' })
  @IsOptional()
  @IsBoolean()
  receiptPresented?: boolean;

  @ApiProperty({ required: false, description: 'G2.4 reason code (picker): wrong_item, damaged_or_defective, customer_changed_mind, price_error, duplicate_charge, other' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  reasonCode?: string;

  @ApiProperty({ required: false, description: 'L2.2 (offline return): the credit the till worked out from its own sale ledger, in minor units. The server recomputes it and refuses (409 CREDIT_MISMATCH, nothing written) when it differs — a different amount is never paid silently.' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  expectedCreditMinor?: number;

  @ApiProperty({ required: false, description: 'L2.2: when the till really made this return (ISO). Only with `offline: true`; used for the return-window days and for judging the PIN session as of that moment. Never later than now.' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  clientCreatedAt?: string;

  @ApiProperty({ required: false, description: 'L2.2: this return is a replay of one made without the server' })
  @IsOptional()
  @IsBoolean()
  offline?: boolean;

  @ApiProperty({ required: false, description: 'L2.2: the store, needed when the sale is named as `key:<idempotencyKey>`' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  storeId?: string;
}
