/** Injectable wall clock so tests can control time (quiet hours, lease expiry, recency). */
export type Clock = () => Date;

export const systemClock: Clock = () => new Date();

export const isoOf = (clock: Clock): string => clock().toISOString();

/** UTC calendar day `YYYY-MM-DD` — the window allowance `maxUsesPerDay` counts in. */
export const utcDay = (d: Date): string => d.toISOString().slice(0, 10);
