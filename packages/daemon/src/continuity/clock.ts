/** Time as the continuity code sees it, so that tests can play hours of it. */
export interface Clock {
  now(): number;
  /** Returns what cancels it. */
  after(ms: number, fn: () => void): () => void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};

/**
 * `clock`, as a time that only grows. When the computer's clock is set back, nobody can tell how long that took (it may
 * have slept as well), so it counts as `unknownMs`: long enough to be taken for a sleep.
 */
export function growing(clock: Clock, unknownMs: number): Clock {
  let last = clock.now();
  let ahead = 0;
  return {
    now: () => {
      const now = clock.now();
      if (now < last) ahead += last - now + (last - now > SMALL_STEP_MS ? unknownMs : 0);
      last = now;
      return now + ahead;
    },
    after: (ms, fn) => clock.after(ms, fn),
  };
}

/** A clock that is kept right over the network moves this much now and then. */
const SMALL_STEP_MS = 1_000;

export const pause = (clock: Clock, ms: number): Promise<void> => new Promise((done) => void clock.after(ms, done));

/** What `work` gives, or undefined after `ms`. */
export function within<T>(clock: Clock, work: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((done, failed) => {
    const cancel = clock.after(ms, () => done(undefined));
    work.then(done, failed).finally(cancel);
  });
}
