/* eslint-disable prettier/prettier */
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONEY_FROM = ['cash', 'bank', 'wallet', 'gateway_clearing', 'payables'];

export class OpeningLineDto {
  @IsString() @MaxLength(60) accountKey: string;
  @IsOptional() @IsNumber() @Min(0) @Max(100_000_000_000) debitPKR?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100_000_000_000) creditPKR?: number;
}
export class SetupDto {
  @Matches(DAY, { message: 'Go-live date must be YYYY-MM-DD.' }) goLiveDate: string;
  @IsOptional() @IsArray() @ArrayMaxSize(80) @ValidateNested({ each: true }) @Type(() => OpeningLineDto) opening?: OpeningLineDto[];
}
export class LockDto {
  @IsOptional() @ValidateIf((_, v) => v !== null) @Matches(MONTH, { message: 'Month must be YYYY-MM.' }) lockedThrough: string | null;
}
export class AccountDto {
  @Matches(/^\d{3,6}$/, { message: 'Code must be 3 to 6 digits.' }) code: string;
  @IsString() @MaxLength(80) name: string;
  @IsIn(['asset', 'liability', 'equity', 'income', 'expense']) type: 'asset' | 'liability' | 'equity' | 'income' | 'expense';
  @IsOptional() @IsString() @MaxLength(40) group?: string;
}
export class EditAccountDto {
  @IsOptional() @IsString() @MaxLength(80) name?: string;
  @IsOptional() @IsBoolean() archived?: boolean;
}
export class JournalLineDto {
  @IsString() @MaxLength(60) accountKey: string;
  @IsOptional() @IsNumber() @Min(0) @Max(100_000_000_000) debitPKR?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100_000_000_000) creditPKR?: number;
  @IsOptional() @IsString() @MaxLength(200) memo?: string;
}
export class JournalDto {
  @Matches(DAY, { message: 'Date must be YYYY-MM-DD.' }) date: string;
  @IsOptional() @IsString() @MaxLength(80) reference?: string;
  @IsOptional() @IsString() @MaxLength(300) memo?: string;
  @IsArray() @ArrayMinSize(2) @ArrayMaxSize(40) @ValidateNested({ each: true }) @Type(() => JournalLineDto) lines: JournalLineDto[];
}
export class ReverseDto {
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(200) reason?: string | null;
}
export class ExpenseDto {
  @Matches(DAY, { message: 'Date must be YYYY-MM-DD.' }) date: string;
  @IsString() @MaxLength(60) accountKey: string;
  @IsNumber() @Min(1) @Max(1_000_000_000) amountPKR: number;
  @IsIn(MONEY_FROM) paidFrom: string;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(120) vendor?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(300) note?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(1_400_000) receipt?: string | null;
}
export class TransferDto {
  @Matches(DAY, { message: 'Date must be YYYY-MM-DD.' }) date: string;
  @IsString() @MaxLength(60) from: string;
  @IsString() @MaxLength(60) to: string;
  @IsNumber() @Min(1) @Max(10_000_000_000) amountPKR: number;
  @IsOptional() @IsNumber() @Min(0) @Max(10_000_000_000) feePKR?: number;
  @IsOptional() @IsString() @MaxLength(200) note?: string;
}
export class AssetDto {
  @IsString() @MaxLength(120) name: string;
  @IsOptional() @IsString() @MaxLength(60) category?: string;
  @Matches(DAY, { message: 'Purchase date must be YYYY-MM-DD.' }) purchaseDate: string;
  @IsNumber() @Min(1) @Max(10_000_000_000) costPKR: number;
  @IsOptional() @IsNumber() @Min(0) @Max(10_000_000_000) salvagePKR?: number;
  @IsInt() @Min(1) @Max(600) usefulLifeMonths: number;
  @IsIn(MONEY_FROM) paidFrom: string;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
}
export class DisposeDto {
  @Matches(DAY, { message: 'Date must be YYYY-MM-DD.' }) date: string;
  @IsOptional() @IsNumber() @Min(0) @Max(10_000_000_000) proceedsPKR?: number;
  @IsOptional() @IsIn(['cash', 'bank', 'wallet']) into?: string;
}
