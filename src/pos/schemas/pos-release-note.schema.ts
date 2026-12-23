import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type PosReleaseNoteDocument = PosReleaseNote & Document;

/** L12 — one "What's new" entry shown in the till after an update. Platform-wide, managed by admins. */
@Schema({ timestamps: true, collection: 'pos_release_notes' })
export class PosReleaseNote {
  /** app version the note is for, e.g. "1.0.5" */
  @Prop({ required: true, trim: true, maxlength: 20 }) version: string;
  @Prop({ required: true, trim: true, maxlength: 80 }) title: string;
  @Prop({ type: [String], default: [] }) items: string[];
  @Prop({ type: Boolean, default: true }) active: boolean;
  @Prop({ type: Date, default: () => new Date() }) publishedAt: Date;
}
export const PosReleaseNoteSchema = SchemaFactory.createForClass(PosReleaseNote);
PosReleaseNoteSchema.index({ active: 1, publishedAt: -1 });
