import { describe, it, expect, vi, afterEach } from 'vitest';
import { NodeScheduler, runScheduledJob } from '../../lib/scheduler.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('runScheduledJob', () => {
  it('runs a synchronous job to completion without logging', async () => {
    const log = vi.fn();
    const fn = vi.fn();
    await runScheduledJob('sync', fn, log);
    expect(fn).toHaveBeenCalledOnce();
    expect(log).not.toHaveBeenCalled();
  });

  it('contains a synchronous throw and logs the job name', async () => {
    const log = vi.fn();
    await expect(runScheduledJob('boom-sync', () => { throw new Error('kaboom'); }, log)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0][0]).toContain('boom-sync');
    expect(log.mock.calls[0][0]).toContain('kaboom');
  });

  it('contains an async rejection and logs the job name', async () => {
    const log = vi.fn();
    await expect(runScheduledJob('boom-async', async () => { throw new Error('rejected'); }, log)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0][0]).toContain('boom-async');
    expect(log.mock.calls[0][0]).toContain('rejected');
  });

  it('waits for an async job before resolving', async () => {
    let finished = false;
    await runScheduledJob('async-ok', async () => {
      await Promise.resolve();
      finished = true;
    });
    expect(finished).toBe(true);
  });
});

describe('NodeScheduler', () => {
  it('contains a throwing interval job and keeps firing on later ticks', async () => {
    vi.useFakeTimers();
    const log = vi.fn();
    const scheduler = new NodeScheduler(log);
    let calls = 0;
    scheduler.every(1000, () => {
      calls++;
      if (calls < 3) throw new Error(`tick ${calls} failed`);
    }, { name: 'flaky' });

    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toBe(3);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0][0]).toContain('flaky');
  });

  it('contains a rejecting interval job instead of emitting unhandledRejection', async () => {
    vi.useFakeTimers();
    const log = vi.fn();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const scheduler = new NodeScheduler(log);
      let calls = 0;
      scheduler.every(1000, async () => {
        calls++;
        throw new Error('async tick failed');
      }, { name: 'async-flaky' });

      await vi.advanceTimersByTimeAsync(2000);
      expect(calls).toBe(2);
      expect(log).toHaveBeenCalledTimes(2);
      expect(log.mock.calls[0][0]).toContain('async-flaky');
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.removeListener('unhandledRejection', unhandled);
    }
  });

  it('contains a rejecting one-shot job and names an unnamed job "timeout"', async () => {
    vi.useFakeTimers();
    const log = vi.fn();
    const scheduler = new NodeScheduler(log);
    scheduler.after(500, async () => { throw new Error('late fail'); });

    await vi.advanceTimersByTimeAsync(500);
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0][0]).toContain('timeout');
    expect(log.mock.calls[0][0]).toContain('late fail');
  });

  it('cancel handles stop future ticks', async () => {
    vi.useFakeTimers();
    const scheduler = new NodeScheduler(() => {});
    const everyFn = vi.fn();
    const afterFn = vi.fn();
    const cancelEvery = scheduler.every(1000, everyFn);
    const cancelAfter = scheduler.after(500, afterFn);

    cancelEvery();
    cancelAfter();
    await vi.advanceTimersByTimeAsync(5000);
    expect(everyFn).not.toHaveBeenCalled();
    expect(afterFn).not.toHaveBeenCalled();
  });
});
