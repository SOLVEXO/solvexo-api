/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type ServiceDepartureDocument = ServiceDeparture & Document;

/**
 * One fixed date of a service that sells seats: a trip leaving on a day, a class on a date, a multi-day stay.
 * The seller adds the dates; customers book seats on one of them. Seats taken are counted from the live bookings, never stored here.
 */
@Schema({ timestamps: true })
export class ServiceDeparture {
  @Prop({ type: String, required: true, index: true }) storeId: string;
  @Prop({ type: String, required: true }) serviceId: string;
  /** Optional name of this date ("Eid special", "Summer batch"). */
  @Prop({ type: String, default: '' }) label: string;
  /** The first day (stored at 00:00 UTC, like a booking's `date`). */
  @Prop({ type: Date, required: true }) date: Date;
  /** The last day of a multi-day departure. Null = a one-day departure. */
  @Prop({ type: Date, default: null }) endDate: Date | null;
  @Prop({ type: String, default: '09:00' }) startTime: string;
  @Prop({ type: Number, required: true, min: 1, max: 5000 }) capacity: number;
  /** Booking closes this many hours before the start. */
  @Prop({ type: Number, default: 24, min: 0, max: 8760 }) cutoffHours: number;
  /** Open = can be booked. Closed = full stop for new bookings (kept). Cancelled = the departure will not run. */
  /** This date's own price per person (null = the service's price). Ignored when the service sells price options. */
  @Prop({ type: Number, default: null, min: 0 }) price: number | null;
  @Prop({ type: String, enum: ['open', 'closed', 'cancelled'], default: 'open' }) status: string;
  @Prop({ type: Boolean, default: false }) isDelete: boolean;
}
export const ServiceDepartureSchema = SchemaFactory.createForClass(ServiceDeparture);
ServiceDepartureSchema.index({ serviceId: 1, date: 1, isDelete: 1 });
