/** A scheduled callback may be sync or async and return any value; the
 *  scheduler contains both synchronous throws and promise rejections. */
export type ScheduledJob = () => void | Promise<unknown>;

export interface Scheduler {
  every(ms: number, fn: ScheduledJob, opts?: { name?: string }): () => void;
  after(ms: number, fn: ScheduledJob, opts?: { name?: string }): () => void;
}

/**
 * Run one scheduled job with full error containment: a synchronous throw and an
 * asynchronous rejection are both logged and swallowed. Neither may escape into
 * the event loop — an uncaughtException / unhandledRejection from a flaky
 * background pass (catalog sync, model discovery, backups, …) would otherwise
 * trip the process safety net and take a 24/7 gateway down over a job whose
 * failure only means "try again on the next tick".
 *
 * Never rejects; resolves once the job has settled (or immediately for a
 * synchronous job) so tests can await it deterministically.
 */
export function runScheduledJob(
  name: string,
  fn: ScheduledJob,
  log: (...args: unknown[]) => void = console.error,
): Promise<void> {
  const report = (err: unknown): void => {
    const message = err instanceof Error ? err.message : String(err);
    log(`[scheduler] job "${name}" failed: ${message}`);
  };
  try {
    const result = fn();
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      return Promise.resolve(result).then(
        () => undefined,
        (err) => { report(err); },
      );
    }
    return Promise.resolve();
  } catch (err) {
    report(err);
    return Promise.resolve();
  }
}

export class NodeScheduler implements Scheduler {
  private readonly log: (...args: unknown[]) => void;

  constructor(log: (...args: unknown[]) => void = console.error) {
    this.log = log;
  }

  every(ms: number, fn: ScheduledJob, opts?: { name?: string }): () => void {
    const name = opts?.name ?? 'interval';
    const id = setInterval(() => {
      void runScheduledJob(name, fn, this.log);
    }, ms);
    return () => clearInterval(id);
  }

  after(ms: number, fn: ScheduledJob, opts?: { name?: string }): () => void {
    const name = opts?.name ?? 'timeout';
    const id = setTimeout(() => {
      void runScheduledJob(name, fn, this.log);
    }, ms);
    return () => clearTimeout(id);
  }
}
