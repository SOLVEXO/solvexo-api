/* eslint-disable prettier/prettier */
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { CLAIM_CATEGORIES, EMPLOYMENT_TYPES, PAY_METHODS, RULE_CATEGORIES, RULE_TYPES } from './payroll.util';

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export class AllowanceDto {
  @IsOptional() @IsString() @MaxLength(40) key?: string;
  @IsString() @MaxLength(60) label: string;
  @IsNumber() @Min(0) @Max(10_000_000) amountPKR: number;
}

export class PayProfileDto {
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(30) employeeCode?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(80) designation?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(80) department?: string | null;
  @IsOptional() @IsIn(EMPLOYMENT_TYPES) employmentType?: string;
  @IsOptional() @ValidateIf((_, v) => v !== null) @Matches(DAY, { message: 'Join date must be a date (YYYY-MM-DD).' }) joinDate?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @Matches(DAY, { message: 'Exit date must be a date (YYYY-MM-DD).' }) exitDate?: string | null;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(30) managerAdminId?: string | null;
  @IsOptional() @IsNumber() @Min(0) @Max(100_000_000) basicSalaryPKR?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(15) @ValidateNested({ each: true }) @Type(() => AllowanceDto) allowances?: AllowanceDto[];
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(30) planId?: string | null;
  @IsOptional() @IsNumber() @Min(0) @Max(100_000_000) bonusTargetPKR?: number;
  @IsOptional() @IsBoolean() eobi?: boolean;
  @IsOptional() @IsIn(PAY_METHODS) payMethod?: string;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(80) bankName?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(120) accountTitle?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(40) accountNumber?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @Matches(/^\d{5}-?\d{7}-?\d$/, { message: 'CNIC must be 13 digits, e.g. 35202-1234567-1.' }) cnic?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(20) ntn?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(1000) notes?: string | null;
  /** Why the salary changed (kept in the salary history). */
  @IsOptional() @IsString() @MaxLength(200) changeNote?: string;
}

export class PlanRuleDto {
  @IsOptional() @IsString() @MaxLength(40) key?: string;
  @IsIn(RULE_TYPES) type: string;
  @IsString() @MaxLength(60) label: string;
  @IsIn(RULE_CATEGORIES) category: string;
  @IsNumber() @Min(0) @Max(10_000_000) ratePKR: number;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsNumber() @Min(0) @Max(100) percent?: number | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsNumber() @Min(0) @Max(100_000_000) capPKR?: number | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(30) unitLabel?: string | null;
}
export class PerfTierDto {
  @IsNumber() @Min(0) @Max(500) fromPct: number;
  @IsNumber() @Min(0) @Max(500) payoutPct: number;
}
export class PerfDto {
  @IsBoolean() enabled: boolean;
  @IsIn(['targets', 'score']) basis: 'targets' | 'score';
  @IsArray() @ArrayMaxSize(8) @ValidateNested({ each: true }) @Type(() => PerfTierDto) tiers: PerfTierDto[];
  @IsArray() @ArrayMaxSize(5) @IsNumber({}, { each: true }) @Min(0, { each: true }) @Max(500, { each: true }) scorePayout: number[];
}
export class PlanDto {
  @IsString() @MaxLength(80) name: string;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(300) description?: string | null;
  @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => PlanRuleDto) rules: PlanRuleDto[];
  @IsOptional() @ValidateIf((_, v) => v !== null) @ValidateNested() @Type(() => PerfDto) performance?: PerfDto | null;
}

export class LeaveTypeDto {
  @IsOptional() @IsString() @MaxLength(40) key?: string;
  @IsString() @MaxLength(40) label: string;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsNumber() @Min(0) @Max(365) daysPerYear: number | null;
  @IsBoolean() paid: boolean;
}
export class PayrollSettingsDto {
  @IsOptional() @IsArray() @ArrayMaxSize(12) @ValidateNested({ each: true }) @Type(() => LeaveTypeDto) leaveTypes?: LeaveTypeDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(6) @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true }) weeklyOff?: number[];
  @IsOptional() @IsInt() @Min(1) @Max(12) leaveYearStartMonth?: number;
}

export class EntryDto {
  @IsString() @MaxLength(30) adminId: string;
  @Matches(MONTH, { message: 'Month must be YYYY-MM.' }) month: string;
  @IsString() @MaxLength(40) ruleKey: string;
  @IsNumber() @Min(0) @Max(100_000) units: number;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(300) note?: string | null;
}
export class DecisionDto {
  @IsIn(['approved', 'rejected']) status: 'approved' | 'rejected';
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(300) reason?: string | null;
}
export class ScoreDto {
  @IsString() @MaxLength(30) adminId: string;
  @Matches(MONTH, { message: 'Month must be YYYY-MM.' }) month: string;
  @IsInt() @Min(1) @Max(5) score: number;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(300) note?: string | null;
}

export class ClaimDto {
  @Matches(DAY, { message: 'Date must be YYYY-MM-DD.' }) date: string;
  @IsIn(CLAIM_CATEGORIES) category: string;
  @IsNumber() @Min(1) @Max(1_000_000) amountPKR: number;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(300) note?: string | null;
  /** Photo of the receipt as a data URL (JPEG, PNG or WebP). */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(1_400_000) receipt?: string | null;
}

export class LeaveDto {
  @IsString() @MaxLength(40) typeKey: string;
  @Matches(DAY, { message: 'From must be YYYY-MM-DD.' }) from: string;
  @Matches(DAY, { message: 'To must be YYYY-MM-DD.' }) to: string;
  @IsOptional() @IsBoolean() halfDay?: boolean;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(300) note?: string | null;
  /** Finance or a manager recording leave for someone else. */
  @IsOptional() @IsString() @MaxLength(30) adminId?: string;
}

export class ListQueryDto {
  @IsOptional() @IsString() @MaxLength(30) adminId?: string;
  @IsOptional() @Matches(MONTH) month?: string;
  @IsOptional() @IsIn(['pending', 'approved', 'rejected', 'cancelled']) status?: string;
}
