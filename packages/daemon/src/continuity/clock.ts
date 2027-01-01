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

export const pause = (clock: Clock, ms: number): Promise<void> => new Promise((done) => void clock.after(ms, done));

/** What `work` gives, or undefined after `ms`. */
export function within<T>(clock: Clock, work: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((done, failed) => {
    const cancel = clock.after(ms, () => done(undefined));
    work.then(done, failed).finally(cancel);
  });
}
