/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema } from 'mongoose';
import { CLAIM_CATEGORIES, EMPLOYMENT_TYPES, PAY_METHODS, RULE_CATEGORIES, RULE_TYPES } from '../payroll.util';
import { ADJUSTMENT_KINDS, RUN_STATUSES, type RunStatus } from '../payroll-run.util';
import type { ClaimCategory, IncentiveRule, LeaveType, PerfConfig } from '../payroll.util';

/**
 * Payroll for Solvexo's own team (Super Admin users), not sellers' staff.
 * Collections are prefixed `payroll_`. Money is whole PKR; days are 'YYYY-MM-DD' and months 'YYYY-MM' (Pakistan time).
 */

// ── Pay profile: one per staff member ─────────────────────────────────────────

@Schema({ _id: false })
export class PayAllowance {
  @Prop({ type: String, required: true }) key: string;
  @Prop({ type: String, required: true }) label: string;
  @Prop({ type: Number, default: 0 }) amountPKR: number;
}
const PayAllowanceSchema = SchemaFactory.createForClass(PayAllowance);

@Schema({ _id: false })
export class SalaryChange {
  @Prop({ type: Date, required: true }) at: Date;
  @Prop({ type: String, default: null }) byAdminId: string | null;
  @Prop({ type: Number, default: 0 }) basicSalaryPKR: number;
  @Prop({ type: Number, default: 0 }) allowancesPKR: number;
  @Prop({ type: String, default: null }) note: string | null;
}
const SalaryChangeSchema = SchemaFactory.createForClass(SalaryChange);

export type PayProfileDocument = PayProfile & Document;
@Schema({ timestamps: true, collection: 'payroll_profiles' })
export class PayProfile {
  @Prop({ type: String, required: true, unique: true }) adminId: string;
  @Prop({ type: String, default: null }) employeeCode: string | null;
  @Prop({ type: String, default: null }) designation: string | null;
  @Prop({ type: String, default: null }) department: string | null;
  @Prop({ type: String, enum: EMPLOYMENT_TYPES, default: 'permanent' }) employmentType: string;
  @Prop({ type: String, default: null }) joinDate: string | null;
  @Prop({ type: String, default: null }) exitDate: string | null;
  /** Off = left out of payroll (an outside partner, someone who left). */
  @Prop({ type: Boolean, default: true }) active: boolean;
  /** Their team manager: sees and adjusts this person's incentives, decides their claims and leave. */
  @Prop({ type: String, default: null, index: true }) managerAdminId: string | null;
  @Prop({ type: Number, default: 0 }) basicSalaryPKR: number;
  /** Fixed monthly amounts: petrol, lunch, mobile… */
  @Prop({ type: [PayAllowanceSchema], default: [] }) allowances: PayAllowance[];
  /** Incentive plan (commission and incentive rules); null = fixed pay only. */
  @Prop({ type: String, default: null }) planId: string | null;
  /** Full performance bonus (paid as a % by the plan's tiers or score). */
  @Prop({ type: Number, default: 0 }) bonusTargetPKR: number;
  @Prop({ type: Boolean, default: false }) eobi: boolean;
  @Prop({ type: String, enum: PAY_METHODS, default: 'bank' }) payMethod: string;
  @Prop({ type: String, default: null }) bankName: string | null;
  @Prop({ type: String, default: null }) accountTitle: string | null;
  /** IBAN, account or wallet number. */
  @Prop({ type: String, default: null }) accountNumber: string | null;
  @Prop({ type: String, default: null }) cnic: string | null;
  @Prop({ type: String, default: null }) ntn: string | null;
  @Prop({ type: String, default: null }) notes: string | null;
  @Prop({ type: [SalaryChangeSchema], default: [] }) salaryHistory: SalaryChange[];
  @Prop({ type: String, default: null }) updatedByAdminId: string | null;
}
export const PayProfileSchema = SchemaFactory.createForClass(PayProfile);

// ── Incentive plan: rules shared by people in the same role ───────────────────

@Schema({ _id: false })
export class PlanRule implements IncentiveRule {
  @Prop({ type: String, required: true }) key: string;
  @Prop({ type: String, enum: RULE_TYPES, required: true }) type: IncentiveRule['type'];
  @Prop({ type: String, required: true }) label: string;
  @Prop({ type: String, enum: RULE_CATEGORIES, default: 'commission' }) category: IncentiveRule['category'];
  @Prop({ type: Number, default: 0 }) ratePKR: number;
  @Prop({ type: Number, default: null }) percent: number | null;
  @Prop({ type: Number, default: null }) capPKR: number | null;
  @Prop({ type: String, default: null }) unitLabel: string | null;
}
const PlanRuleSchema = SchemaFactory.createForClass(PlanRule);

export type IncentivePlanDocument = IncentivePlan & Document;
@Schema({ timestamps: true, collection: 'payroll_plans' })
export class IncentivePlan {
  @Prop({ type: String, required: true }) name: string;
  @Prop({ type: String, default: null }) description: string | null;
  @Prop({ type: [PlanRuleSchema], default: [] }) rules: PlanRule[];
  @Prop({ type: MongooseSchema.Types.Mixed, default: null }) performance: PerfConfig | null;
  @Prop({ type: Boolean, default: false }) isDelete: boolean;
  @Prop({ type: String, default: null }) updatedByAdminId: string | null;
}
export const IncentivePlanSchema = SchemaFactory.createForClass(IncentivePlan);

// ── Settings (one document) ───────────────────────────────────────────────────

export type PayrollSettingsDocument = PayrollSettings & Document;
@Schema({ timestamps: true, collection: 'payroll_settings' })
export class PayrollSettings {
  @Prop({ type: String, default: 'default', unique: true }) key: string;
  @Prop({ type: [MongooseSchema.Types.Mixed], default: null }) leaveTypes: LeaveType[] | null;
  /** Weekly days off (0 = Sunday … 6 = Saturday); not counted as leave. */
  @Prop({ type: [Number], default: [0] }) weeklyOff: number[];
  /** Month the leave year starts (7 = July, with the financial year). */
  @Prop({ type: Number, default: 7 }) leaveYearStartMonth: number;
  /** Salaried tax scale (progressive bands); null = the built-in starting point. */
  @Prop({ type: [MongooseSchema.Types.Mixed], default: null }) taxBands: { fromPKR: number; ratePct: number }[] | null;
  /** Finance confirmed the scale and EOBI amounts are current. Changing either clears it. */
  @Prop({ type: Date, default: null }) taxConfirmedAt: Date | null;
  @Prop({ type: String, default: null }) taxConfirmedByAdminId: string | null;
  @Prop({ type: Number, default: null }) eobiEmployeePKR: number | null;
  @Prop({ type: Number, default: null }) eobiEmployerPKR: number | null;
  @Prop({ type: String, default: null }) updatedByAdminId: string | null;
}
export const PayrollSettingsSchema = SchemaFactory.createForClass(PayrollSettings);

// ── Manual counts (listings, shipments, tickets…) ─────────────────────────────

export const ENTRY_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type EntryStatus = (typeof ENTRY_STATUSES)[number];

export type PayEntryDocument = PayEntry & Document;
/** Units of a manual rule for one person and month. Added by a manager (approved at once) or by the person (pending). */
@Schema({ timestamps: true, collection: 'payroll_entries' })
export class PayEntry {
  @Prop({ type: String, required: true, index: true }) adminId: string;
  @Prop({ type: String, required: true, index: true }) month: string;
  @Prop({ type: String, required: true }) ruleKey: string;
  @Prop({ type: Number, required: true }) units: number;
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, enum: ENTRY_STATUSES, default: 'pending' }) status: EntryStatus;
  @Prop({ type: String, required: true }) createdByAdminId: string;
  @Prop({ type: String, default: null }) decidedByAdminId: string | null;
  @Prop({ type: Date, default: null }) decidedAt: Date | null;
  @Prop({ type: String, default: null }) reason: string | null;
  @Prop({ type: Boolean, default: false }) isDelete: boolean;
}
export const PayEntrySchema = SchemaFactory.createForClass(PayEntry);

export type PayScoreDocument = PayScore & Document;
/** A manager's 1–5 score for someone's month (for a score-based performance bonus). */
@Schema({ timestamps: true, collection: 'payroll_scores' })
export class PayScore {
  @Prop({ type: String, required: true }) adminId: string;
  @Prop({ type: String, required: true }) month: string;
  @Prop({ type: Number, required: true, min: 1, max: 5 }) score: number;
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, required: true }) byAdminId: string;
}
export const PayScoreSchema = SchemaFactory.createForClass(PayScore);
PayScoreSchema.index({ adminId: 1, month: 1 }, { unique: true });

// ── Expense claims ────────────────────────────────────────────────────────────

export type ExpenseClaimDocument = ExpenseClaim & Document;
@Schema({ timestamps: true, collection: 'payroll_claims' })
export class ExpenseClaim {
  @Prop({ type: String, required: true, index: true }) adminId: string;
  @Prop({ type: String, required: true }) date: string;
  @Prop({ type: String, enum: CLAIM_CATEGORIES, required: true }) category: ClaimCategory;
  @Prop({ type: Number, required: true }) amountPKR: number;
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, default: null }) receiptUrl: string | null;
  @Prop({ type: String, enum: ENTRY_STATUSES, default: 'pending' }) status: EntryStatus;
  @Prop({ type: String, default: null }) decidedByAdminId: string | null;
  @Prop({ type: Date, default: null }) decidedAt: Date | null;
  @Prop({ type: String, default: null }) reason: string | null;
  /** The month whose pay includes it: the month it was approved (the next month when that month's payroll is already approved). */
  @Prop({ type: String, default: null, index: true }) payMonth: string | null;
  /** The approved payroll run that paid it. */
  @Prop({ type: String, default: null }) paidRunId: string | null;
  @Prop({ type: Boolean, default: false }) isDelete: boolean;
}
export const ExpenseClaimSchema = SchemaFactory.createForClass(ExpenseClaim);

// ── Leave ─────────────────────────────────────────────────────────────────────

export const LEAVE_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type LeaveStatus = (typeof LEAVE_STATUSES)[number];

export type LeaveRequestDocument = LeaveRequest & Document;
@Schema({ timestamps: true, collection: 'payroll_leave' })
export class LeaveRequest {
  @Prop({ type: String, required: true, index: true }) adminId: string;
  @Prop({ type: String, required: true }) typeKey: string;
  @Prop({ type: String, required: true }) from: string;
  @Prop({ type: String, required: true }) to: string;
  @Prop({ type: Boolean, default: false }) halfDay: boolean;
  /** Working days, worked out when it was asked for. */
  @Prop({ type: Number, required: true }) days: number;
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, enum: LEAVE_STATUSES, default: 'pending' }) status: LeaveStatus;
  @Prop({ type: String, required: true }) createdByAdminId: string;
  @Prop({ type: String, default: null }) decidedByAdminId: string | null;
  @Prop({ type: Date, default: null }) decidedAt: Date | null;
  @Prop({ type: String, default: null }) reason: string | null;
}
export const LeaveRequestSchema = SchemaFactory.createForClass(LeaveRequest);

// ── Monthly payroll run ──────────────────────────────────────────────────────

export type PayRunDocument = PayRun & Document;
/** One month's payroll: draft → pending_approval (finance sends it) → approved (owner) → paid (finance marked every line). */
@Schema({ timestamps: true, collection: 'payroll_runs' })
export class PayRun {
  @Prop({ type: String, required: true, unique: true }) month: string;
  @Prop({ type: String, enum: RUN_STATUSES, default: 'draft' }) status: RunStatus;
  @Prop({ type: Date, default: null }) calculatedAt: Date | null;
  @Prop({ type: String, required: true }) createdByAdminId: string;
  @Prop({ type: Date, default: null }) submittedAt: Date | null;
  @Prop({ type: String, default: null }) submittedByAdminId: string | null;
  @Prop({ type: Date, default: null }) approvedAt: Date | null;
  @Prop({ type: String, default: null }) approvedByAdminId: string | null;
  /** Why it was sent back to draft. */
  @Prop({ type: String, default: null }) returnNote: string | null;
  @Prop({ type: Date, default: null }) paidAt: Date | null;
  @Prop({ type: MongooseSchema.Types.Mixed, default: null }) totals: Record<string, number> | null;
}
export const PayRunSchema = SchemaFactory.createForClass(PayRun);

@Schema({ _id: true, timestamps: false })
export class PayAdjustment {
  @Prop({ type: String, enum: ADJUSTMENT_KINDS, required: true }) kind: string;
  @Prop({ type: String, required: true }) label: string;
  /** Positive; a tax correction may be negative. */
  @Prop({ type: Number, required: true }) amountPKR: number;
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, default: null }) byAdminId: string | null;
  @Prop({ type: Date, default: null }) at: Date | null;
}
const PayAdjustmentSchema = SchemaFactory.createForClass(PayAdjustment);

export type PayLineDocument = PayLine & Document;
/** One person's payslip in a run. Totals are stored, so an approved payslip never changes. */
@Schema({ timestamps: true, collection: 'payroll_lines' })
export class PayLine {
  @Prop({ type: String, required: true, index: true }) runId: string;
  @Prop({ type: String, required: true }) month: string;
  @Prop({ type: String, required: true, index: true }) adminId: string;
  /** Name, job, bank and identity as they were when calculated. */
  @Prop({ type: MongooseSchema.Types.Mixed, default: {} }) snapshot: Record<string, any>;
  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] }) earnings: any[];
  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] }) leaveDeductions: any[];
  @Prop({ type: [PayAdjustmentSchema], default: [] }) adjustments: PayAdjustment[];
  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] }) plannedRecoveries: any[];
  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] }) recoveries: any[];
  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] }) deductions: any[];
  @Prop({ type: [String], default: [] }) claimIds: string[];
  @Prop({ type: Number, default: 0 }) grossPKR: number;
  @Prop({ type: Number, default: 0 }) taxablePKR: number;
  @Prop({ type: Number, default: 0 }) taxPKR: number;
  @Prop({ type: Number, default: 0 }) eobiEmployeePKR: number;
  @Prop({ type: Number, default: 0 }) eobiEmployerPKR: number;
  @Prop({ type: Number, default: 0 }) totalDeductionsPKR: number;
  @Prop({ type: Number, default: 0 }) netPKR: number;
  @Prop({ type: [String], default: [] }) notes: string[];
  @Prop({ type: String, enum: ['unpaid', 'paid'], default: 'unpaid' }) status: 'unpaid' | 'paid';
  @Prop({ type: String, default: null }) paidOn: string | null;
  @Prop({ type: String, default: null }) paidMethod: string | null;
  @Prop({ type: String, default: null }) paidReference: string | null;
  @Prop({ type: String, default: null }) paidByAdminId: string | null;
}
export const PayLineSchema = SchemaFactory.createForClass(PayLine);
PayLineSchema.index({ runId: 1, adminId: 1 }, { unique: true });

// ── Advances and loans ───────────────────────────────────────────────────────

export type PayAdvanceDocument = PayAdvance & Document;
/** Money given ahead of pay, recovered in monthly instalments when a payroll run is approved. */
@Schema({ timestamps: true, collection: 'payroll_advances' })
export class PayAdvance {
  @Prop({ type: String, required: true, index: true }) adminId: string;
  @Prop({ type: String, enum: ['advance', 'loan'], default: 'advance' }) kind: 'advance' | 'loan';
  @Prop({ type: Number, required: true }) amountPKR: number;
  @Prop({ type: Number, required: true }) installmentPKR: number;
  @Prop({ type: Number, default: 0 }) recoveredPKR: number;
  @Prop({ type: String, required: true }) givenOn: string;
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, enum: ['active', 'closed'], default: 'active' }) status: 'active' | 'closed';
  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] }) recoveries: { runId: string; month: string; amountPKR: number }[];
  @Prop({ type: String, required: true }) createdByAdminId: string;
}
export const PayAdvanceSchema = SchemaFactory.createForClass(PayAdvance);
