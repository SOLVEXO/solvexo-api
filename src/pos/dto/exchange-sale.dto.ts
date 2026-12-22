/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import { IsObject, IsOptional, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { CreateSaleDto } from './create-sale.dto';
import { RefundSaleDto } from './refund-sale.dto';

/**
 * L2: one exchange = the items coming back (`return`, exactly the body of POST sales/:saleId/refund) + the new items (`sale`, exactly the body of POST sales).
 * The two documents are made in one call, linked by an exchange id, and the whole request is idempotent on the `Idempotency-Key` header.
 */
export class ExchangeSaleDto {
  @ApiProperty({ type: RefundSaleDto, description: 'The returned items. `items` is required (an exchange is never a "full refund").' })
  @IsObject()
  @ValidateNested()
  @Type(() => RefundSaleDto)
  return: RefundSaleDto;

  @ApiProperty({ type: CreateSaleDto, description: 'The new sale: its `payments` are what the customer pays for the new items (the refund leg is settled separately, to the original method or as store credit). Its idempotencyKey is derived from the exchange key.' })
  @IsObject()
  @ValidateNested()
  @Type(() => CreateSaleDto)
  sale: CreateSaleDto;

  @ApiProperty({ required: false, description: 'Offline replay: when the exchange was made on the till (informational; the new sale carries its own offline timestamp).' })
  @IsOptional()
  clientCreatedAt?: string;
}
