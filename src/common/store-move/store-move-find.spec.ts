/* eslint-disable prettier/prettier */
import { Logger } from '@nestjs/common';
import { Types } from 'mongoose';
import { findMoveDoc, moveKey } from './store-move.util';

const lean = (v: any) => ({ lean: async () => v });
const storeId = new Types.ObjectId().toString();

describe('finding the move record', () => {
  afterEach(() => jest.restoreAllMocks());

  it('finds it by ObjectId and leaves it alone', async () => {
    const doc = { _id: new Types.ObjectId(), storeId: new Types.ObjectId(storeId), status: 'connected' };
    const model: any = { findOne: jest.fn(() => lean(doc)), updateOne: jest.fn() };
    expect(await findMoveDoc(model, storeId)).toBe(doc);
    expect(model.updateOne).not.toHaveBeenCalled();
  });

  it('a record whose store id was saved as text is found by the text and repaired, so later writes by store id reach it', async () => {
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const doc = { _id: new Types.ObjectId(), storeId, status: 'queued' };
    const model: any = {
      findOne: jest.fn((f: any) => lean(f.$expr ? doc : null)),
      updateOne: jest.fn(async () => ({ matchedCount: 1 })),
    };
    const found = await findMoveDoc(model, storeId, new Logger('t'), 'WordPress move');
    expect(found).toMatchObject({ _id: doc._id, status: 'queued' });
    expect(found.storeId).toBeInstanceOf(Types.ObjectId);
    expect(model.findOne).toHaveBeenNthCalledWith(1, { storeId: new Types.ObjectId(storeId) });
    expect(model.updateOne).toHaveBeenCalledWith({ _id: doc._id }, { $set: { storeId: new Types.ObjectId(storeId) } });
    expect(warned).toHaveBeenCalledWith(expect.stringMatching(/kept its store id as text/));
  });

  it('a failed repair still returns the record (the run then writes through its _id)', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const doc = { _id: new Types.ObjectId(), storeId, status: 'queued' };
    const model: any = { findOne: jest.fn((f: any) => lean(f.$expr ? doc : null)), updateOne: jest.fn(async () => { throw new Error('down'); }) };
    const found = await findMoveDoc(model, storeId, new Logger('t'));
    expect(found._id).toBe(doc._id);
    expect(moveKey(found, storeId)).toEqual({ _id: doc._id });
  });

  it('says when there is no record, and the key falls back to the store id without one', async () => {
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const model: any = { findOne: jest.fn(() => lean(null)), updateOne: jest.fn() };
    expect(await findMoveDoc(model, storeId, new Logger('t'), 'Shopify move')).toBeNull();
    expect(warned).toHaveBeenCalledWith(`Shopify move ${storeId}: no move record found`);
    expect(moveKey(null, storeId)).toEqual({ storeId });
  });
});
