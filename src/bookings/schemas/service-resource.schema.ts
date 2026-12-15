/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type ServiceResourceDocument = ServiceResource & Document;

/**
 * A room, chair, treatment bed or machine that an appointment occupies. A service can need one of several: a time is bookable only
 * while at least one of them is free, and the same resource can be shared by different services (no double-booking the room).
 */
@Schema({ timestamps: true })
export class ServiceResource {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, required: true }) sellerId: string;
  @Prop({ type: String, required: true }) name: string;
  @Prop({ type: String, enum: ['active', 'inactive'], default: 'active' }) status: string;
  @Prop({ default: false }) isDelete: boolean;
}

export const ServiceResourceSchema = SchemaFactory.createForClass(ServiceResource);
ServiceResourceSchema.index({ storeId: 1, isDelete: 1, status: 1 });
