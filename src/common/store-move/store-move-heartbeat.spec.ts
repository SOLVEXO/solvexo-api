/* eslint-disable prettier/prettier */
import { MoveInterruptedError, MoveReplacedError, setMoveShutdown, startMoveHeartbeat, stopWhenReplaced } from './store-move.util';

describe('store move heartbeat', () => {
  afterEach(() => { jest.useRealTimers(); setMoveShutdown(false); });

  it('marks the move as alive every minute while this run is its current one, and stops when told', async () => {
    jest.useFakeTimers();
    const updateOne = jest.fn(async () => ({ matchedCount: 1 }));
    const beat = startMoveHeartbeat({ updateOne } as any, { storeId: 's1', jobId: { $in: ['j1', null] } });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(updateOne).toHaveBeenCalledWith({ storeId: 's1', jobId: { $in: ['j1', null] } }, { $set: { heartbeatAt: expect.any(Date) } });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(updateOne).toHaveBeenCalledTimes(2);
    expect(beat.lost).toBe(false);
    beat.stop();
    await jest.advanceTimersByTimeAsync(180_000);
    expect(updateOne).toHaveBeenCalledTimes(2);
  });

  it('turns lost once a newer start replaced the run, and a failed beat is not taken for that', async () => {
    jest.useFakeTimers();
    const updateOne = jest.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue({ matchedCount: 0 });
    const beat = startMoveHeartbeat({ updateOne } as any, { storeId: 's1' });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(beat.lost).toBe(false);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(beat.lost).toBe(true);
    beat.stop();
  });

  it('a replaced run stops at its next record', async () => {
    const state = { lost: false };
    async function* records() { yield 1; yield 2; yield 3; }
    const seen: number[] = [];
    const fetch = stopWhenReplaced(records, state);
    await expect((async () => { for await (const x of fetch()) { seen.push(x); if (x === 2) state.lost = true; } })()).rejects.toBeInstanceOf(MoveReplacedError);
    expect(seen).toEqual([1, 2]);
  });

  it('a run stops at its next record once the server begins shutting down', async () => {
    async function* records() { yield 1; yield 2; yield 3; }
    const seen: number[] = [];
    const fetch = stopWhenReplaced(records, { lost: false });
    await expect((async () => { for await (const x of fetch()) { seen.push(x); if (x === 1) setMoveShutdown(true); } })()).rejects.toBeInstanceOf(MoveInterruptedError);
    expect(seen).toEqual([1]);
  });
});
