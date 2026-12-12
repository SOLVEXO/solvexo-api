/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';
import { BookableServicesService } from './bookable-services.service';

type StarterService = { name: string; description: string; minutes: number; usd: number; buffer?: number; capacity?: number };
type Starter = { label: string; days: number[]; start: string; end: string; services: StarterService[] };

const MON_SAT = [1, 2, 3, 4, 5, 6];
const MON_FRI = [1, 2, 3, 4, 5];

/** Ready-made starting points. Everything is a normal editable service: the seller changes or deletes any of it. */
export const STARTERS: Record<string, Starter> = {
  salon: {
    label: 'Salon & beauty', days: MON_SAT, start: '10:00', end: '19:00',
    services: [
      { name: 'Haircut', description: 'Wash, cut and style.', minutes: 45, usd: 15, buffer: 10 },
      { name: 'Hair colour', description: 'Full colour with a consultation first.', minutes: 120, usd: 50, buffer: 10 },
      { name: 'Facial', description: 'Deep cleansing facial.', minutes: 60, usd: 30, buffer: 10 },
      { name: 'Manicure & pedicure', description: 'Nail shaping, care and polish.', minutes: 60, usd: 25, buffer: 10 },
    ],
  },
  clinic: {
    label: 'Clinic & doctor', days: MON_SAT, start: '09:00', end: '17:00',
    services: [
      { name: 'Consultation', description: 'A first visit to discuss your concern.', minutes: 30, usd: 20, buffer: 5 },
      { name: 'Follow-up visit', description: 'A short visit to review your progress.', minutes: 15, usd: 10, buffer: 5 },
      { name: 'Online consultation', description: 'A video call with the doctor.', minutes: 20, usd: 15 },
    ],
  },
  skin: {
    label: 'Skin & aesthetic clinic', days: MON_SAT, start: '10:00', end: '19:00',
    services: [
      { name: 'Skin consultation & analysis', description: 'A dermatologist looks at your skin and plans your treatment.', minutes: 30, usd: 12, buffer: 5 },
      { name: 'HydraFacial', description: 'Deep cleanse, exfoliation and hydration in one sitting.', minutes: 60, usd: 45, buffer: 10 },
      { name: 'Laser hair removal (one area)', description: 'One session on one area. Courses of six are cheaper.', minutes: 45, usd: 22, buffer: 10 },
      { name: 'Chemical peel', description: 'A medical-grade peel chosen for your skin type.', minutes: 45, usd: 35, buffer: 10 },
      { name: 'Microneedling', description: 'Collagen induction for scars, pores and texture.', minutes: 60, usd: 55, buffer: 15 },
      { name: 'Botox (per area)', description: 'Softens lines in one area. Includes a two-week review.', minutes: 30, usd: 90, buffer: 10 },
      { name: 'PRP hair restoration', description: 'Your own platelets, used to thicken thinning hair.', minutes: 60, usd: 65, buffer: 15 },
    ],
  },
  dental: {
    label: 'Dental clinic', days: MON_SAT, start: '09:00', end: '20:00',
    services: [
      { name: 'Check-up & clean', description: 'Examination, X-rays if needed and a scale and polish.', minutes: 45, usd: 12, buffer: 10 },
      { name: "Children's check-up", description: 'A gentle visit with fluoride and advice for parents.', minutes: 30, usd: 9, buffer: 10 },
      { name: 'Teeth whitening', description: 'In-chair whitening with a take-home top-up kit.', minutes: 60, usd: 65, buffer: 15 },
      { name: 'Composite filling', description: 'A tooth-coloured filling placed in one visit. Price per tooth.', minutes: 45, usd: 22, buffer: 10 },
      { name: 'Root canal treatment', description: 'A single-visit root canal; the crown is a separate visit.', minutes: 90, usd: 90, buffer: 20 },
      { name: 'Implant consultation', description: 'Examination, a scan and a written plan with the exact price.', minutes: 45, usd: 10, buffer: 15 },
    ],
  },
  tutor: {
    label: 'Tutor & classes', days: MON_SAT, start: '15:00', end: '21:00',
    services: [
      { name: 'One-to-one lesson', description: 'A private lesson, online or in person.', minutes: 60, usd: 12 },
      { name: 'Trial lesson', description: 'A short first lesson to meet the teacher.', minutes: 30, usd: 5 },
      { name: 'Exam preparation', description: 'A focused session for an upcoming exam.', minutes: 90, usd: 18 },
    ],
  },
  repair: {
    label: 'Repair & home service', days: MON_SAT, start: '09:00', end: '18:00',
    services: [
      { name: 'Inspection visit', description: 'We look at the problem and give you a quote.', minutes: 30, usd: 8 },
      { name: 'Standard repair', description: 'A repair of up to one hour.', minutes: 60, usd: 20, buffer: 15 },
      { name: 'Installation', description: 'Installing a new item at your place.', minutes: 90, usd: 30, buffer: 15 },
    ],
  },
  classes: {
    label: 'Classes & workshops (group timetable)', days: MON_SAT, start: '09:00', end: '20:00',
    services: [
      { name: 'Group class', description: 'A class where several people join at the same time. Seats are limited.', minutes: 60, usd: 8, capacity: 12 },
      { name: 'Workshop', description: 'A longer hands-on session for a small group.', minutes: 120, usd: 20, capacity: 8 },
      { name: 'Private session', description: 'A one-to-one session instead of the group class.', minutes: 60, usd: 25 },
    ],
  },
  fitness: {
    label: 'Fitness & wellness', days: MON_FRI, start: '07:00', end: '20:00',
    services: [
      { name: 'Personal training', description: 'A one-to-one session with a trainer.', minutes: 60, usd: 20 },
      { name: 'Massage', description: 'Relaxing full-body massage.', minutes: 60, usd: 25, buffer: 10 },
      { name: 'Group class', description: 'A class where several people join the same time.', minutes: 60, usd: 8 },
    ],
  },
};

// Rough price scale so the placeholder prices look sensible in the store's own currency. The seller sets the real prices.
const RATE: Record<string, number> = { USD: 1, EUR: 0.9, GBP: 0.8, PKR: 280, INR: 83, AED: 3.7, SAR: 3.75, BDT: 110, CAD: 1.35, AUD: 1.5, TRY: 32, NGN: 1500, EGP: 48 };
const priceIn = (usd: number, cur: string) => { const r = RATE[cur] ?? 1; const v = usd * r; return v >= 100 ? Math.round(v / 50) * 50 : Math.max(1, Math.round(v)); };

@Injectable()
export class BookingStartersService {
  constructor(private readonly db: DatabaseService, private readonly services: BookableServicesService) {}

  list() {
    return Object.entries(STARTERS).map(([key, s]) => ({ key, label: s.label, services: s.services.map((x) => x.name) }));
  }

  /**
   * Adds the starter's services (and weekly hours) to the store. Services come in as DRAFTS paid at the appointment, so nothing
   * goes live with placeholder prices until the seller has looked at it and published it. A name the store already has is skipped.
   */
  async apply(sellerId: string, storeId: string, key: string) {
    const starter = STARTERS[key];
    if (!starter) throw new BadRequestException('Unknown setup. Pick one from the list.');
    const store: any = await verifyStoreOwnershipOrForbidden(this.db.repositories.storeModel, storeId, sellerId);
    const currency = String(store?.baseCurrency || 'USD').toUpperCase();
    const existing: any[] = await this.db.repositories.bookableServiceModel.find({ storeId, isDelete: false }).select('name').lean();
    const have = new Set(existing.map((e) => String(e.name).trim().toLowerCase()));
    const created: string[] = []; const skipped: string[] = [];
    for (const s of starter.services) {
      if (have.has(s.name.toLowerCase())) { skipped.push(s.name); continue; }
      // eslint-disable-next-line no-await-in-loop
      const res: any = await this.services.createService(sellerId, storeId, {
        name: s.name, description: s.description, durationMinutes: s.minutes, price: priceIn(s.usd, currency), currency,
        locationTypes: ['in_person'], inPersonAddress: { addressLine1: 'Add your address', city: '-', phone: '-' },
        paymentMode: 'pay_later', bufferMinutes: s.buffer ?? 0, ...(s.capacity ? { capacityPerSlot: s.capacity } : {}), status: 'draft',
      } as any);
      // eslint-disable-next-line no-await-in-loop
      await this.services.setAvailability(sellerId, storeId, String(res.data._id), {
        weeklyRules: starter.days.map((d) => ({ dayOfWeek: d, startTime: starter.start, endTime: starter.end })), exceptions: [],
      } as any);
      created.push(s.name);
    }
    return { success: true, data: { created, skipped, currency } };
  }
}
