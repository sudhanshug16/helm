/** Injectable wall clock so tests can control time (quiet hours, lease expiry, recency). */
export type Clock = () => Date;

export const systemClock: Clock = () => new Date();
