/* eslint-disable prettier/prettier */
import { Logger } from '@nestjs/common';
import { WaitingError } from 'bullmq';
import { ActiveMoveJobs, jobWillRetry } from './move-worker.util';
import { MoveInterruptedError, moveShutdownBegun, setMoveShutdown } from './store-move.util';

const log = new Logger('test');
const job = (id: string) => ({ id, token: `tok-${id}`, data: { storeId: 's1' }, moveToWait: jest.fn(async () => 0) }) as any;

describe('move worker: a deploy hands the running move back to the queue', () => {
  beforeEach(() => { jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined); jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined); });
  afterEach(() => { jest.restoreAllMocks(); setMoveShutdown(false); });

  it('a run the shutdown interrupted puts its job back in the queue and is counted neither done nor failed', async () => {
    const jobs = new ActiveMoveJobs(log, 'WordPress');
    const j = job('woo-1');
    await expect(jobs.run(j, async () => { throw new MoveInterruptedError(); })).rejects.toBeInstanceOf(WaitingError);
    expect(j.moveToWait).toHaveBeenCalledWith('tok-woo-1');
    expect(j.moveToWait).toHaveBeenCalledTimes(1);
  });

  it('any other failure, and a finished run, pass through untouched', async () => {
    const jobs = new ActiveMoveJobs(log, 'WordPress');
    const j = job('woo-2');
    await expect(jobs.run(j, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(jobs.run(j, async () => undefined)).resolves.toBeUndefined();
    expect(j.moveToWait).not.toHaveBeenCalled();
  });

  it('the shutdown hook tells runs to stop, waits a moment, then hands back whatever is still running, once', async () => {
    const jobs = new ActiveMoveJobs(log, 'WordPress');
    const j = job('woo-3');
    let release!: () => void;
    const running = jobs.run(j, () => new Promise<void>((_, reject) => { release = () => reject(new MoveInterruptedError()); }));
    await jobs.releaseAll(100);
    expect(moveShutdownBegun()).toBe(true);
    expect(j.moveToWait).toHaveBeenCalledTimes(1);
    // The run reaches its next record and stops: the job is not handed back a second time.
    release();
    await expect(running).rejects.toBeInstanceOf(WaitingError);
    expect(j.moveToWait).toHaveBeenCalledTimes(1);
  });

  it('a run that finishes just after its job was handed back does not report it done (the next server re-checks the move)', async () => {
    const jobs = new ActiveMoveJobs(log, 'WordPress');
    const j = job('woo-4');
    let finish!: () => void;
    const running = jobs.run(j, () => new Promise<void>((resolve) => { finish = resolve; }));
    await jobs.releaseAll(50);
    finish();
    await expect(running).rejects.toBeInstanceOf(WaitingError);
  });

  it('with nothing running the hook does nothing, and a failed hand-back is logged, not thrown', async () => {
    const jobs = new ActiveMoveJobs(log, 'WordPress');
    await jobs.releaseAll(50);
    expect(moveShutdownBegun()).toBe(false);
    const j = job('woo-5');
    j.moveToWait.mockRejectedValue(new Error('lock mismatch'));
    await expect(jobs.run(j, async () => { throw new MoveInterruptedError(); })).rejects.toBeInstanceOf(WaitingError);
    expect(Logger.prototype.error).toHaveBeenCalledWith(expect.stringMatching(/could not be handed back: lock mismatch/));
  });
});

describe('move worker: whether a failed job runs again on its own', () => {
  it('retries while attempts remain; a job the stalled check gave up on, or with no job, is final', () => {
    expect(jobWillRetry({ attemptsMade: 1, opts: { attempts: 2 } } as any, new Error('killed'))).toBe(true);
    expect(jobWillRetry({ attemptsMade: 2, opts: { attempts: 2 } } as any, new Error('killed'))).toBe(false);
    expect(jobWillRetry({ attemptsMade: 0, opts: { attempts: 2 } } as any, new Error('job stalled more than allowable limit'))).toBe(false);
    expect(jobWillRetry(undefined, new Error('x'))).toBe(false);
  });
});
