import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { dateLabel, dateTime, shortTime } from "../presentation";
import { formatCell } from "../automations";
import { formatValue, splitDateTime } from "../../views/studio/model";

const NativeDateTimeFormat = Intl.DateTimeFormat;
const zone = new NativeDateTimeFormat().resolvedOptions().timeZone;
const MINUTE = 60_000;
let clock = Date.parse("2031-01-01T00:00:00Z");
let built = 0;

const at = (ms: number) => { clock = ms; setSystemTime(new Date(ms)); };

beforeEach(() => {
  // Later than anything an earlier test cached, so each test starts with formatters that have expired.
  at(clock + 10 * MINUTE);
  built = 0;
  Intl.DateTimeFormat = new Proxy(NativeDateTimeFormat, {
    construct(target, args) { built++; return Reflect.construct(target, args); },
  });
});

afterEach(() => {
  Intl.DateTimeFormat = NativeDateTimeFormat;
  process.env.TZ = zone;
  setSystemTime();
});

const fresh = (value: string, options: Intl.DateTimeFormatOptions) => new NativeDateTimeFormat(undefined, options).format(new Date(value));
const TIME = { hour: "numeric", minute: "2-digit" } as const;
const DAY = { month: "short", day: "numeric" } as const;

test("dates read the same as from a formatter built for each call", () => {
  const values = ["2024-02-29T12:00:00.000Z", "2025-12-31T23:59:59.999Z", "2026-01-01T00:00:00.000Z", "2026-03-08T10:30:00.000Z",
    "2026-07-04T00:05:00+05:30", "2026-11-01T06:15:00.000Z", "1999-06-15T18:45:00.000Z"];
  // Twice, interleaved: the second round reads every format from the cache.
  for (let round = 0; round < 2; round++) {
    for (const value of values) {
      const sameTime = Date.parse(value);
      expect(dateTime(value)).toBe(fresh(value, { ...DAY, ...TIME }));
      expect(dateLabel(value)).toBe(fresh(value, { ...DAY, year: "numeric" }));
      expect(shortTime(value, sameTime)).toBe(fresh(value, TIME));
      expect(shortTime(value, sameTime + 3 * 24 * 60 * MINUTE)).toBe(fresh(value, DAY));
    }
  }
});

test("missing and invalid dates behave as before", () => {
  for (const format of [dateTime, dateLabel, shortTime]) {
    expect(format()).toBe("—");
    expect(format("")).toBe("—");
    expect(() => format("not a date")).toThrow(RangeError);
  }
});

test("a list builds each format once, not once per row", () => {
  for (let row = 0; row < 60; row++) {
    const value = new Date(clock - row * 60 * MINUTE).toISOString();
    dateTime(value);
    shortTime(value);
  }
  expect(built).toBe(3); // date and time, time only, day only
});

test("a time becomes a day as soon as midnight passes, without waiting for the cache", () => {
  process.env.TZ = "UTC";
  const value = "2032-05-10T23:59:30.000Z";
  at(Date.parse("2032-05-10T23:59:50.000Z"));
  expect(shortTime(value)).toBe(fresh(value, TIME));
  at(clock + 20_000);
  expect(shortTime(value)).toBe(fresh(value, DAY));
});

test("a new time zone shows within a minute", () => {
  process.env.TZ = "UTC";
  const value = "2033-05-10T12:00:00.000Z";
  at(Date.parse(value));
  const before = [dateTime(value), shortTime(value)];
  process.env.TZ = "Asia/Tokyo";
  at(clock + MINUTE);
  const after = [dateTime(value), shortTime(value)];
  expect(after).toEqual([fresh(value, { ...DAY, ...TIME }), fresh(value, TIME)]);
  expect(after).not.toEqual(before);
});

test("setting the clock back does not keep a formatter past its minute", () => {
  const value = new Date(clock).toISOString();
  dateTime(value);
  at(clock - 30 * MINUTE);
  dateTime(value);
  expect(built).toBe(2);
});

test("date-only values keep their calendar day west and east of UTC", () => {
  try {
    for (const tz of ["America/Los_Angeles", "UTC", "Asia/Kolkata"]) {
      process.env.TZ = tz;
      const now = new Date(2026, 5, 1).getTime();
      expect(formatValue("2026-12-18", "date", now)).toBe("Fri, Dec 18");
      expect(formatValue("2026-01-01", "date", now)).toBe("Thu, Jan 1");
      expect(splitDateTime("2026-12-18", now)?.primary).toBe("Dec 18");
      expect(formatCell("2026-12-18", "date")).toContain("18");
    }
    process.env.TZ = "America/Los_Angeles";
    expect(formatValue("2026-12-18T02:00:00Z", "date", new Date(2026, 5, 1).getTime())).toBe("Thu, Dec 17");
  } finally {
    process.env.TZ = zone;
  }
});
