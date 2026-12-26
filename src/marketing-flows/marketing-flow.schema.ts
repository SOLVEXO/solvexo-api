/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type MarketingFlowDocument = HydratedDocument<MarketingFlow>;
export type MarketingFlowRunDocument = HydratedDocument<MarketingFlowRun>;

export const FLOW_STATUSES = ['draft', 'active', 'paused'] as const;
export type FlowStatus = (typeof FLOW_STATUSES)[number];

/** A seller-built email flow: one trigger, then up to 12 steps (wait / email / condition) run in order for every person who enters. */
@Schema({ timestamps: true })
export class MarketingFlow {
  _id: string;

  @Prop({ required: true, index: true }) storeId: string;
  @Prop({ required: true, trim: true, maxlength: 80 }) name: string;
  @Prop({ type: String, enum: FLOW_STATUSES, default: 'draft' }) status: FlowStatus;
  @Prop({ type: String, required: true }) trigger: string;
  // Normalised by marketing-flow.util.ts (never trusted as sent by the browser).
  @Prop({ type: [Object], default: [] }) steps: any[];
  // A person leaves the flow as soon as they place an order in this store (checked before every step).
  @Prop({ type: Boolean, default: false }) exitOnOrder: boolean;

  // People are only enrolled for events that happen AFTER the flow was first switched on.
  @Prop({ type: Date, default: null }) activatedAt: Date | null;
  // Scan position of the enrolment job: everything up to here was already looked at.
  @Prop({ type: Date, default: null }) enrollCursor: Date | null;
  @Prop({ default: 0 }) sentCount: number;

  createdAt?: Date;
  updatedAt?: Date;
}
export const MarketingFlowSchema = SchemaFactory.createForClass(MarketingFlow);
MarketingFlowSchema.index({ storeId: 1, createdAt: -1 });
MarketingFlowSchema.index({ status: 1 });

/** One person moving through one flow. `refKey` makes enrolment idempotent (a subscriber, an order or a person, depending on the trigger). */
@Schema({ timestamps: true })
export class MarketingFlowRun {
  _id: string;

  @Prop({ required: true }) flowId: string;
  @Prop({ required: true }) storeId: string;
  @Prop({ required: true, lowercase: true, trim: true }) email: string;
  @Prop({ type: String, default: null }) userId: string | null;
  @Prop({ type: String, default: '' }) orderNumber: string;
  @Prop({ required: true }) refKey: string;

  @Prop({ default: 0 }) stepIndex: number;
  // When the next step is due. While a worker handles the run this is pushed into the future (a lease), so two ticks never overlap.
  @Prop({ type: Date, required: true }) nextRunAt: Date;
  @Prop({ type: String, enum: ['active', 'completed', 'exited'], default: 'active' }) status: 'active' | 'completed' | 'exited';
  @Prop({ type: String, default: null }) exitReason: string | null;

  createdAt?: Date;
  updatedAt?: Date;
}
export const MarketingFlowRunSchema = SchemaFactory.createForClass(MarketingFlowRun);
MarketingFlowRunSchema.index({ flowId: 1, refKey: 1 }, { unique: true });
MarketingFlowRunSchema.index({ status: 1, nextRunAt: 1 });
MarketingFlowRunSchema.index({ flowId: 1, status: 1 });
