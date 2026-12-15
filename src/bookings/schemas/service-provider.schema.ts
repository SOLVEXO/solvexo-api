/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type ServiceProviderDocument = ServiceProvider & Document;

export interface ProviderWeeklyRule { dayOfWeek: number; startTime: string; endTime: string }
export interface ProviderException { date: Date; type: 'closed' | 'custom'; customStart?: string | null; customEnd?: string | null }

/**
 * A person who takes appointments (a doctor, a stylist, a tutor). One service can have several: each has their own weekly hours
 * and days off and is booked separately, so two customers can book the same time with two different people. A service with no
 * provider works exactly as before (the service's own hours).
 */
@Schema({ timestamps: true })
export class ServiceProvider {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, required: true }) sellerId: string;
  @Prop({ type: String, required: true }) name: string;
  @Prop({ type: String, default: null }) image: string | null;
  @Prop({ type: [String], default: [] }) serviceIds: string[];
  @Prop({ type: [Object], default: [] }) weeklyRules: ProviderWeeklyRule[];
  @Prop({ type: [Object], default: [] }) exceptions: ProviderException[];
  /** Optional link to a login-enabled staff member of this store: that person then sees only this provider's appointments. */
  @Prop({ type: String, default: null }) staffId: string | null;
  // Share of each completed appointment's price that this person earns (the seller pays it out themselves).
  @Prop({ type: Number, default: 0, min: 0, max: 100 }) commissionPercent: number;
  @Prop({ type: String, enum: ['active', 'inactive'], default: 'active' }) status: string;
  @Prop({ default: false }) isDelete: boolean;
}

export const ServiceProviderSchema = SchemaFactory.createForClass(ServiceProvider);
ServiceProviderSchema.index({ storeId: 1, isDelete: 1, status: 1 });
ServiceProviderSchema.index({ serviceIds: 1 });
