/* eslint-disable prettier/prettier */
import { PaymentService } from './payment.service';

/** Card holds and chargebacks, exercised on the service methods alone. */
const make = (repositories: any, stripe: any) => {
  const service: any = Object.create(PaymentService.prototype);
  service.databaseService = { repositories };
  service.stripe = stripe;
  service.activityLogService = { log: jest.fn() };
  return service;
};

const order = (statuses: string[], shippingFee = 5) => ({
  sellerOrders: [{ shippingFee, items: statuses.map((status) => ({ status, totalPrice: 10, taxUSD: 1 })) }],
});

describe('authorized card payments', () => {
  it('never captures cancelled lines, and drops shipping only when the whole sub-order is cancelled', () => {
    const service = make({}, null);
    expect(service.cancelledValue([order(['cancelled', 'pending'])])).toBe(11);
    expect(service.cancelledValue([order(['cancelled', 'cancelled'])])).toBe(27);
  });

  it.each([
    [['cancelled', 'cancelled'], 1],
    [['cancelled', 'pending'], 0],
  ])('releases the hold only when nothing is left (%j)', async (statuses, calls) => {
    const stripe = { paymentIntents: { cancel: jest.fn() } };
    const service = make({
      paymentTransactionModel: { findOne: jest.fn().mockResolvedValue({ _id: 't', stripePaymentIntentId: 'pi', orderIds: ['o'] }), updateOne: jest.fn() },
      orderModel: { find: () => ({ lean: async () => [order(statuses as string[])] }), updateMany: jest.fn() },
    }, stripe);
    await service.releaseAuthorizationIfNothingLeft('o');
    expect(stripe.paymentIntents.cancel).toHaveBeenCalledTimes(calls as number);
  });
});

describe('chargeback on a seller (Connect) charge', () => {
  it('pulls the disputed share back and returns it when the dispute is won', async () => {
    const stripe = {
      charges: { retrieve: jest.fn().mockResolvedValue({ amount: 2000, transfer: 'tr' }) },
      transfers: {
        retrieve: jest.fn().mockResolvedValue({ amount: 2000, amount_reversed: 0, currency: 'usd', destination: 'acct' }),
        createReversal: jest.fn().mockResolvedValue({ id: 'trr' }),
        create: jest.fn(),
      },
    };
    const updateOne = jest.fn();
    const service = make({ paymentTransactionModel: { updateOne } }, stripe);

    await service.reverseDisputedTransfer({ _id: 't' }, { id: 'dp', charge: 'ch', amount: 500 });
    expect(stripe.transfers.createReversal).toHaveBeenCalledWith('tr', { amount: 500 }, { idempotencyKey: 'dispute-reversal-dp' });

    await service.restoreDisputedTransfer({ disputeId: 'dp', reversedMinorAmount: 500, transferCurrency: 'usd', transferDestination: 'acct' });
    expect(stripe.transfers.create).toHaveBeenCalledWith({ amount: 500, currency: 'usd', destination: 'acct' }, { idempotencyKey: 'dispute-restore-dp' });
  });
});
