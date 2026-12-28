/* eslint-disable prettier/prettier */
import { ApiProperty } from '@nestjs/swagger';
import {
  IsString, IsNotEmpty, IsArray, ValidateNested,
  IsNumber, IsOptional, IsEnum, Min, Max, IsInt, IsDateString, IsBoolean, ValidateIf, MaxLength,
  Matches, ArrayMaxSize,
} from 'class-validator';
import { Type } from 'class-transformer';
import { PaymentLineDto } from './payment.dto';

export class ModifierChoiceDto {
  @ApiProperty({ example: '665group1' }) @IsString() @IsNotEmpty() @MaxLength(40) groupId: string;
  @ApiProperty({ type: [String] }) @IsArray() @IsString({ each: true }) @MaxLength(40, { each: true }) optionIds: string[];
}

export class SaleItemDto {
  @ApiProperty({ required: false, type: [ModifierChoiceDto], description: 'G4.5: the modifier options chosen for this line (ids only — the SERVER prices them)' })
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => ModifierChoiceDto)
  modifiers?: ModifierChoiceDto[];

  @ApiProperty({ example: '664product1', required: false, description: 'Required unless isCustom' })
  @ValidateIf((o) => !o.isCustom)
  @IsString()
  @IsNotEmpty()
  productId: string;

  @ApiProperty({ example: '664variant1', required: false, description: 'Required unless isCustom' })
  @ValidateIf((o) => !o.isCustom)
  @IsString()
  @IsNotEmpty()
  variantId: string;

  @ApiProperty({ required: false, description: 'G3.2: knowingly sell units of an EXPIRED lot. Needs a manager (PIN in x-pos-approver-token); audited. Ignored on offline sales (the server never blocks those).' })
  @IsOptional()
  @IsBoolean()
  sellExpired?: boolean;

  @ApiProperty({ required: false, description: 'G2.4 custom item: a line with no catalog product. Needs `customName` and `unitPrice`; never touches stock; needs a manager above the store\'s limit.' })
  @IsOptional()
  @IsBoolean()
  isCustom?: boolean;

  @ApiProperty({ required: false, example: 'Gift wrapping' })
  @ValidateIf((o) => !!o.isCustom)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  customName?: string;

  @ApiProperty({ required: false, enum: ['standard', 'exempt'], description: 'custom item: standard = the store tax rate, exempt = no tax on this line' })
  @IsOptional()
  @IsEnum(['standard', 'exempt'])
  taxCategory?: 'standard' | 'exempt';

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  customNote?: string;

  @ApiProperty({ example: 2, description: 'Whole units; a fractional quantity (down to 0.001) is only accepted for a variant marked soldByWeight.' })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  qty: number;

  @ApiProperty({ required: false, example: 19.99, description: 'Offline replay only: the unit price the till actually CHARGED. Recorded as the price of the line if it matches a genuine price of the variant within the offline window; otherwise recorded anyway and flagged unverified. Ignored for ordinary online sales.' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  unitPrice?: number;

  @ApiProperty({ required: false, example: 5876, description: `G1b: integer twin of unitPrice in the currency's minor unit. Cross-check only: if both are sent and disagree the sale is still accepted at the server's values and the mismatch is recorded (never a rejection).` })
  @IsOptional()
  // no strict validation on purpose: a malformed twin must never reject a sale — the server records it as a mismatch and uses its own values
  unitPriceMinor?: number;

  @ApiProperty({ required: false, enum: ['weight', 'unit'], description: 'FIX-2b: what the till meant — informational only. The SERVER decides from the variant (soldByWeight) and stamps soldBy / weightGrams / pricePerKgMinor on the stored line.' })
  @IsOptional()
  soldBy?: 'weight' | 'unit';

  @ApiProperty({ required: false, description: 'FIX-2b: exact grams of a weighed line (informational; the server derives it from qty).' })
  @IsOptional()
  weightGrams?: number;

  @ApiProperty({ required: false, description: 'FIX-2b: unit price per kg in minor units (informational).' })
  @IsOptional()
  pricePerKgMinor?: number;
}

export class CreateSaleDto {
  @ApiProperty({ required: false, description: 'L5: automatic promotions the till applied ({promotionId, name, amountMinor}). Sent together with discountType=amount and discountValue = their sum; re-checked on the server (a difference is recorded, never silently trusted online).' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  promotions?: Array<{ promotionId: string; name: string; amountMinor: number }>;

  @ApiProperty({ required: false, description: 'G2.4: a POS-enabled seller coupon code. Validated server-side; cannot be combined with a manual discount; not on offline or held sales.' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  couponCode?: string;

  @ApiProperty({ example: '664abc123' })
  @IsString()
  @IsNotEmpty()
  storeId: string;

  @ApiProperty({ example: '664session1' })
  @IsString()
  @IsNotEmpty()
  sessionId: string;

  @ApiProperty({ example: '664register1' })
  @IsString()
  @IsNotEmpty()
  registerId: string;

  @ApiProperty({ example: '664employee1' })
  @IsString()
  @IsNotEmpty()
  employeeId: string;

  @ApiProperty({ type: [SaleItemDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SaleItemDto)
  items: SaleItemDto[];

  @ApiProperty({ example: 0, required: false, description: 'Flat discount amount (legacy form — prefer discountType + discountValue)' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  discount?: number;

  @ApiProperty({ enum: ['amount', 'percent'], required: false, description: 'How `discountValue` is read; the server computes the discount amount' })
  @IsOptional()
  @IsEnum(['amount', 'percent'])
  discountType?: 'amount' | 'percent';

  @ApiProperty({ example: 10, required: false })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  discountValue?: number;
  @ApiProperty({ required: false, example: 5876, description: `G1b: integer twin of discountValue — only when discountType is 'amount' (a percentage is not money). Cross-check only.` })
  @IsOptional()
  // no strict validation on purpose: a malformed twin must never reject a sale — the server records it as a mismatch and uses its own values
  discountValueMinor?: number;

  @ApiProperty({ required: false, deprecated: true, description: 'IGNORED. Tax is computed by the server from the store tax rate.' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  tax?: number;

  @ApiProperty({ required: false, example: 58.76, description: 'The total the device displayed. The server computes its own; a difference beyond one minor unit is rejected (TOTAL_MISMATCH)' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  clientTotal?: number;
  @ApiProperty({ required: false, example: 5876, description: `G1b: integer twin of clientTotal (minor units). Cross-check only.` })
  @IsOptional()
  // no strict validation on purpose: a malformed twin must never reject a sale — the server records it as a mismatch and uses its own values
  clientTotalMinor?: number;

  @ApiProperty({ enum: ['cash', 'card', 'other', 'raast_qr', 'store_credit'], default: 'cash', description: 'Single-payment form; ignored when `payments` is sent' })
  @IsEnum(['cash', 'card', 'other', 'raast_qr', 'store_credit'])
  paymentMethod: string;

  @ApiProperty({ type: [PaymentLineDto], required: false, description: 'Split tender: one entry per tender. Overrides paymentMethod.' })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PaymentLineDto)
  payments?: PaymentLineDto[];

  @ApiProperty({ required: false, example: 50, description: 'Single cash payment only: what the customer handed over (server computes change)' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  amountTendered?: number;
  @ApiProperty({ required: false, example: 5876, description: `G1b: integer twin of amountTendered (minor units). Cross-check only.` })
  @IsOptional()
  // no strict validation on purpose: a malformed twin must never reject a sale — the server records it as a mismatch and uses its own values
  amountTenderedMinor?: number;

  @ApiProperty({ required: false, description: 'Single non-cash payment: card auth code / bank reference' })
  @IsOptional()
  @IsString()
  paymentReference?: string;

  @ApiProperty({ required: false, example: '664user1' })
  @IsOptional()
  @IsString()
  customerId?: string;

  @ApiProperty({ required: false, example: 'Sarah M.' })
  @IsOptional()
  @IsString()
  customerName?: string;

  @ApiProperty({ required: false, example: 'Customer requested gift wrap' })
  @IsOptional()
  @IsString()
  notes?: string;

  @ApiProperty({ enum: ['completed', 'held'], default: 'completed', required: false })
  @IsOptional()
  @IsEnum(['completed', 'held'])
  status?: 'completed' | 'held';

  @ApiProperty({ required: false, example: 3, description: 'The POS settingsVersion (tax rate…) the device priced this sale with — see GET /pos/settings and POST /pos/sales/quote' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  settingsVersion?: number;

  @ApiProperty({ required: false, description: 'G4.5: price the sale with this price book (else the customer\'s book, else list prices)' })
  @IsOptional() @IsString() @MaxLength(40)
  priceBookId?: string;

  @ApiProperty({ required: false, description: 'G3.3 (D2): redeem this many loyalty points as a discount (whole points, online only, needs customerId; cannot be combined with a coupon or manual discount). The server prices it.' })
  @IsOptional()
  @IsInt()
  @Min(1)
  redeemPoints?: number;

  @ApiProperty({ required: false, description: 'ISO time the sale was really made on the device (offline sales)' })
  @IsOptional()
  @IsDateString()
  clientCreatedAt?: string;

  @ApiProperty({ required: false, example: 'OFF-3FA9C1-0007', description: 'Offline replays only: the provisional receipt number the till PRINTED before the sale synced. Stored as a LOOKUP reference (unique per store, searchable in Orders / Returns) — never used for sequencing and never the invoice number.' })
  @IsOptional()
  @IsString()
  @Matches(/^OFF-[A-Za-z0-9]{1,12}-\d{1,8}$/, { message: 'provisionalNumber must look like OFF-<device>-<number>' })
  provisionalNumber?: string;

  @ApiProperty({ required: false, description: 'true when this is a queued sale being replayed after the device was offline' })
  @IsOptional()
  @IsBoolean()
  offline?: boolean;

  @ApiProperty({ required: false, description: 'L1: the till priced and recorded this sale locally BEFORE syncing (send together with offline=true and clientCreatedAt). The sold price is accepted (differences stored as a price-difference record, flagged/alerted when unverified); a coupon, points or store credit on it were validated live by the till and are validated again here.' })
  @IsOptional()
  @IsBoolean()
  localFirst?: boolean;

  @ApiProperty({ required: false, description: 'FIX-10: the `offlogin.*` proof of an employee who signed in on the till by PIN while the server was out of reach. Re-validated when the sale syncs; a sale whose proof does not hold is flagged for review.' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  offlineLogin?: string;

  @ApiProperty({ required: false, example: 'idem_abc123', description: 'Client-generated key — prevents duplicate sales on retry' })
  @IsOptional()
  @IsString()
  idempotencyKey?: string;
}

/** L1: one queued sale inside a batch, with the employee / approver tokens it was rung up under (the headers of a single POST sales). */
export class BatchSaleItemDto {
  @ApiProperty({ type: () => CreateSaleDto }) @ValidateNested() @Type(() => CreateSaleDto) sale: CreateSaleDto;
  @ApiProperty({ required: false }) @IsOptional() @IsString() employeeToken?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsString() approverToken?: string;
}

export class BatchSalesDto {
  @ApiProperty({ type: [BatchSaleItemDto], description: 'Oldest first, at most 25. Each is processed in order and independently: one refusal does not stop the others.' })
  @IsArray() @ValidateNested({ each: true }) @Type(() => BatchSaleItemDto) sales: BatchSaleItemDto[];
}
