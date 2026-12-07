/* eslint-disable prettier/prettier */
import { BookingsService } from './bookings.service';

describe('booking reminder by SMS', () => {
  const run = async (smsReminders: boolean, phone: string | null, gatewaySuccess = true) => {
    const startsAt = new Date(Date.now() + 1.5 * 3_600_000);
    const booking: any = {
      _id: 'b1', storeId: 's1', buyerId: 'u1', serviceId: 'sv1', customerPhone: phone, customerName: 'Sara',
      date: new Date(startsAt.toISOString().slice(0, 10) + 'T00:00:00Z'), startTime: startsAt.toISOString().slice(11, 16), status: 'confirmed', reminderSentAt: null,
    };
    const db: any = { repositories: {
      bookingModel: { find: () => ({ limit: () => ({ lean: async () => [booking] }) }), updateOne: async () => ({ modifiedCount: 1 }) },
      bookableServiceModel: { findById: () => ({ select: () => ({ lean: async () => ({ name: 'Haircut', reminderHours: 2 }) }) }) },
      storeModel: { findById: () => ({ select: () => ({ lean: async () => ({ timezone: 'UTC', country: 'PK', name: 'Glow Salon' }) }) }) },
    } };
    const sms: { to: string; text: string; storeId: string }[] = [];
    const moduleRef: any = { get: (cls: any) => (cls.name === 'SmsGatewayService'
      ? { sendTransactional: async (storeId: string, to: string, text: string) => { sms.push({ storeId, to, text }); return gatewaySuccess ? { success: true } : { success: false, error: 'gateway off' }; } }
      : { sendOrderTemplate: async () => undefined }) };
    const settings: any = { get: async () => ({ smsReminders }) };
    const svc = new (BookingsService as any)(db, {}, {}, { notify: async () => undefined }, {}, {}, { send: async () => undefined }, undefined, undefined, moduleRef, settings);
    const r = await svc.sendBookingReminders();
    await new Promise((x) => setTimeout(x, 20));
    return { sent: r.sent, sms };
  };

  it('sends one SMS when the seller switched it on', async () => {
    const r = await run(true, '+923001112233');
    expect(r.sent).toBe(1);
    expect(r.sms.length).toBe(1);
    expect(r.sms[0].to).toBe('+923001112233');
    expect(r.sms[0].storeId).toBe('s1');
    expect(r.sms[0].text.includes('Glow Salon')).toBe(true);
    expect(r.sms[0].text.includes('Haircut')).toBe(true);
  });
  it('sends nothing when it is off (the default)', async () => {
    expect((await run(false, '+923001112233')).sms.length).toBe(0);
  });
  it('sends nothing when the customer left no phone', async () => {
    expect((await run(true, null)).sms.length).toBe(0);
  });
  it('a gateway that refuses does not break the reminder', async () => {
    const r = await run(true, '+923001112233', false);
    expect(r.sent).toBe(1);
  });
});
