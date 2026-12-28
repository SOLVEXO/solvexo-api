/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

/** `running` = Active and `stopped` = Ended in the seller's words. */
export const EXPERIMENT_STATUSES = ['draft', 'scheduled', 'running', 'paused', 'stopped'] as const;
/** Launch: a change goes live (for good). Event: live for a period, then rolled back by itself. Experiment: A/B test. */
export const ROLLOUT_TYPES = ['launch', 'event', 'experiment'] as const;
export type RolloutType = (typeof ROLLOUT_TYPES)[number];
export type ExperimentStatus = (typeof EXPERIMENT_STATUSES)[number];
/** `store` = store-wide changes (theme, discounts, wholesale catalogs) of a launch or event; no per-visitor overrides. */
export type ExperimentKind = 'section' | 'theme_settings' | 'store';
export interface RolloutChanges {
  themeId?: string | null;
  discounts?: { id: string; type: 'automatic' | 'code'; on: boolean }[];
  catalogs?: { id: string; on: boolean }[];
}

/**
 * An A/B test on ONE section's settings (`section`) or on theme settings (`theme_settings`).
 * Variant `a` is always the current look (no changes); variant `b` carries `overrides`: plain settings values only
 * (no code, no HTML structure). Visitors are bucketed by a hash of their random analytics visitor id, so a visitor
 * keeps the same variant, and only visitors who allowed analytics ever enter a test.
 */
@Schema({ timestamps: true, collection: 'experiments' })
export class Experiment {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, required: true, trim: true, maxlength: 80 }) name: string;
  @Prop({ type: String, enum: ['section', 'theme_settings', 'store'], required: true }) kind: ExperimentKind;
  @Prop({ type: String, enum: EXPERIMENT_STATUSES, default: 'draft' }) status: ExperimentStatus;
  @Prop({ type: String, enum: ROLLOUT_TYPES, default: 'experiment' }) rolloutType: RolloutType;
  @Prop({ type: Date, default: null }) startAt: Date | null;
  @Prop({ type: Date, default: null }) endAt: Date | null;
  /** Share of eligible visitors that enter the test (1-100). */
  @Prop({ type: Number, default: 100 }) trafficPercent: number;
  /** Share of the entered visitors that see variant b (1-99). */
  @Prop({ type: Number, default: 50 }) splitB: number;
  /** kind 'section': the section `_id` (string) the overrides are applied to. */
  @Prop({ type: String, default: null }) sectionId: string | null;
  @Prop({ type: String, default: '', maxlength: 80 }) variantBName: string;
  @Prop({ type: Object, default: {} }) overrides: Record<string, string | number | boolean>;
  @Prop({ type: Object, default: null }) changes: RolloutChanges | null;
  /** Whether `changes` are in effect right now, and what was there before them. */
  @Prop({ type: Boolean, default: false }) changesApplied: boolean;
  @Prop({ type: Object, default: null }) changesBefore: RolloutChanges | null;
  @Prop({ type: Date, default: null }) startedAt: Date | null;
  @Prop({ type: Date, default: null }) stoppedAt: Date | null;
  /** After the seller picks a winner: 'a' (back to the original for everyone) or 'b' (b is served to everyone). */
  @Prop({ type: String, enum: ['a', 'b', null], default: null }) winner: 'a' | 'b' | null;
  @Prop({ type: Date, default: null }) appliedAt: Date | null;
}
export type ExperimentDocument = Experiment & Document;
export const ExperimentSchema = SchemaFactory.createForClass(Experiment);
ExperimentSchema.index({ storeId: 1, status: 1 });
