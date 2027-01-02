import { describe, expect, test } from "bun:test";
import { checkWhen, dueBetween, matchesEvent, momentInWords, nextDue, topicMatches, When, whenInWords } from "../index";

describe("events", () => {
  test("topic globs: * one segment, ** many, exact", () => {
    expect(topicMatches("github.pull_request.*", "github.pull_request.opened")).toBe(true);
    expect(topicMatches("github.*", "github.pull_request.opened")).toBe(false);
    expect(topicMatches("github.**", "github.pull_request.opened")).toBe(true);
    expect(topicMatches("**", "anything.at.all")).toBe(true);
    expect(topicMatches("github.pull_*.opened", "github.pull_request.opened")).toBe(true);
    expect(topicMatches("stripe.charge.failed", "stripe.charge.failed")).toBe(true);
    expect(topicMatches("stripe.charge.failed", "stripe.charge.succeeded")).toBe(false);
    expect(topicMatches("acme/jobs.failed", "acme.jobs.failed")).toBe(true);
    expect(topicMatches("acme/*", "acme.jobs")).toBe(true);
  });

  test("`about`: one glob has to fit if there is one, and none that begins with ! may", () => {
    const waits = (topic: string, about: string[] = []) => When.parse({ kind: "event", topic, about });
    const merged = (about: string) => ({ topic: "github.pull_request.merged", about });
    expect(matchesEvent(waits("github.pull_request.*"), merged("acme/api"))).toBe(true);
    expect(matchesEvent(waits("github.issues.*"), merged("acme/api"))).toBe(false);
    expect(matchesEvent(waits("github.**", ["acme/*", "other/one"]), merged("acme/api"))).toBe(true);
    expect(matchesEvent(waits("github.**", ["acme/*", "other/one"]), merged("other/two"))).toBe(false);
    expect(matchesEvent(waits("github.**", ["!acme/secret"]), merged("acme/api"))).toBe(true);
    expect(matchesEvent(waits("github.**", ["!acme/secret"]), merged("acme/secret"))).toBe(false);
    expect(matchesEvent(waits("github.**", ["acme/*", "!acme/secret"]), merged("acme/secret"))).toBe(false);
    expect(matchesEvent({ kind: "repeat", cron: "0 9 * * *", timezone: "UTC" }, merged("acme/api"))).toBe(false);
  });
});

const repeat = (cron: string, timezone = "UTC"): When => ({ kind: "repeat", cron, timezone });
const once = (at: string, timezone = "UTC"): When => ({ kind: "once", at, timezone });
const due = (when: When, after: string, until: string, max?: number) => dueBetween(when, new Date(after), new Date(until), max).map((d) => d.toISOString().replace(":00.000Z", "Z"));
const next = (when: When, after: string) => nextDue(when, new Date(after))?.toISOString().replace(":00.000Z", "Z");

describe("due times", () => {
  test("5 fields with ranges, steps and names; of day of month and day of week one is enough when both are named", () => {
    expect(due(repeat("*/15 9-10 * * mon-fri"), "2026-12-04T10:30:00Z", "2026-12-07T09:15:00Z")).toEqual(["2026-12-04T10:45Z", "2026-12-07T09:00Z", "2026-12-07T09:15Z"]);
    expect(due(repeat("0 0 1 * 0"), "2026-11-30T12:00:00Z", "2026-12-14T00:00:00Z")).toEqual(["2026-12-01T00:00Z", "2026-12-06T00:00Z", "2026-12-13T00:00Z"]);
    // A field that begins with * names no day: every second day, if it is a Monday.
    expect(due(repeat("0 0 */2 * 1"), "2026-12-01T12:00:00Z", "2026-12-31T00:00:00Z")).toEqual(["2026-12-07T00:00Z", "2026-12-21T00:00Z"]);
    expect(due(repeat("0 9 * * fri-sun"), "2026-12-07T00:00:00Z", "2026-12-14T00:00:00Z")).toEqual(["2026-12-11T09:00Z", "2026-12-12T09:00Z", "2026-12-13T09:00Z"]);
    expect(due(repeat("0 9 * * 7"), "2026-12-07T00:00:00Z", "2026-12-14T00:00:00Z")).toEqual(["2026-12-13T09:00Z"]);
    expect(next(repeat("0 9 * dec sat"), "2027-01-01T00:00:00Z")).toBe("2027-12-04T09:00Z");
  });

  test("after the one moment, up to and with the other; of too many the newest", () => {
    expect(due(repeat("0 9 * * *"), "2026-12-07T09:00:00Z", "2026-12-08T09:00:00Z")).toEqual(["2026-12-08T09:00Z"]);
    expect(due(repeat("0 9 * * *"), "2026-12-07T09:00:00Z", "2026-12-07T09:00:00Z")).toEqual([]);
    expect(due(repeat("0 9 * * *"), "2026-12-08T09:00:00Z", "2026-12-01T09:00:00Z")).toEqual([]);
    expect(due(repeat("*/5 * * * *"), "2026-01-01T00:00:00Z", "2026-12-07T09:12:00Z", 3)).toEqual(["2026-12-07T09:00Z", "2026-12-07T09:05Z", "2026-12-07T09:10Z"]);
    expect(due(repeat("*/5 * * * *"), "2026-01-01T00:00:00Z", "2026-12-07T09:12:00Z")).toHaveLength(1000);
    expect(due(repeat("*/5 * * * *"), "2026-12-01T00:00:00Z", "2026-12-31T00:00:00Z", Infinity)).toHaveLength(30 * 288);
    expect(due(once("2027-01-02T17:00:00+01:00"), "2027-01-02T15:59:59Z", "2027-01-02T16:00:00Z")).toEqual(["2027-01-02T16:00Z"]);
    expect(due(once("2027-01-02T17:00:00+01:00"), "2027-01-02T16:00:00Z", "2028-01-02T16:00:00Z")).toEqual([]);
    expect(next(once("2027-01-02T17:00:00+01:00"), "2027-01-02T00:00:00Z")).toBe("2027-01-02T16:00Z");
    expect(next(once("2027-01-02T17:00:00+01:00"), "2027-01-02T16:00:00Z")).toBeUndefined();
    const event: When = { kind: "event", topic: "slack.*", about: [] };
    expect([due(event, "2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z"), next(event, "2026-01-01T00:00:00Z")]).toEqual([[], undefined]);
  });

  test("the zone counts, not where the computer stands", () => {
    // Made in Kolkata, done by a server in UTC.
    expect(next(repeat("0 9 * * mon", "Asia/Kolkata"), "2026-12-07T03:29:59Z")).toBe("2026-12-07T03:30Z");
    expect(next(repeat("30 0 * * mon", "Asia/Kolkata"), "2026-12-01T00:00:00Z")).toBe("2026-12-06T19:00Z");
    expect(next(repeat("0 23 1 * *", "America/Los_Angeles"), "2026-12-01T12:00:00Z")).toBe("2026-12-02T07:00Z");
    // The zones that are farthest away.
    expect(next(repeat("0 0 * * *", "Pacific/Kiritimati"), "2026-12-07T09:59:00Z")).toBe("2026-12-07T10:00Z");
    expect(next(repeat("59 23 * * *", "Pacific/Pago_Pago"), "2026-12-07T10:00:00Z")).toBe("2026-12-07T10:59Z");
    expect(due(repeat("59 23 * * *", "Pacific/Pago_Pago"), "2026-12-07T10:00:00Z", "2026-12-07T10:59:00Z")).toEqual(["2026-12-07T10:59Z"]);
  });

  test("a time that the clock leaves out is due right after the gap, and one that comes twice only once", () => {
    const night = repeat("30 2 * * *", "Europe/Berlin");
    expect(due(night, "2027-03-27T00:00:00Z", "2027-03-29T12:00:00Z")).toEqual(["2027-03-27T01:30Z", "2027-03-28T01:00Z", "2027-03-29T00:30Z"]);
    expect(due(night, "2027-10-30T00:00:00Z", "2027-11-01T12:00:00Z")).toEqual(["2027-10-30T00:30Z", "2027-10-31T00:30Z", "2027-11-01T01:30Z"]);
    expect(next(night, "2027-10-31T00:30:00Z")).toBe("2027-11-01T01:30Z");
    // Two that fall into the gap are one, also together with the one right after it.
    expect(due(repeat("*/20 1-3 * * *", "Europe/Berlin"), "2027-03-28T00:30:00Z", "2027-03-28T01:20:00Z")).toEqual(["2027-03-28T00:40Z", "2027-03-28T01:00Z", "2027-03-28T01:20Z"]);
    // A gap at midnight, and one of half an hour.
    expect(due(repeat("0 0 * * *", "Africa/Cairo"), "2027-04-29T12:00:00Z", "2027-04-30T12:00:00Z")).toEqual(["2027-04-29T22:00Z"]);
    expect(due(repeat("15 2 * * *", "Australia/Lord_Howe"), "2027-10-02T00:00:00Z", "2027-10-03T00:00:00Z")).toEqual(["2027-10-02T15:30Z"]);
  });

  test("what repeats in every hour goes on when the clock is changed", () => {
    for (const day of ["2027-03-28", "2027-10-31"]) {
      const times = dueBetween(repeat("*/15 * * * *", "Europe/Berlin"), new Date(`${day}T00:00:00Z`), new Date(`${day}T06:00:00Z`));
      expect(times.map(Number)).toEqual(Array.from({ length: 24 }, (_, i) => Date.parse(`${day}T00:15:00Z`) + i * 15 * 60_000));
    }
  });

  test("over years in zones that change their clocks, a daily time comes once a day, and every way to ask gives the same", () => {
    for (const zone of ["Europe/Berlin", "America/New_York", "America/Santiago", "Africa/Cairo", "Australia/Lord_Howe", "Africa/Casablanca", "Asia/Kolkata"]) {
      for (const cron of ["30 2 * * *", "0 0 * * *", "30 23 * * *"]) {
        const [from, to] = [new Date("2026-01-01T12:00:00Z"), new Date("2028-01-01T12:00:00Z")];
        const all = dueBetween(repeat(cron, zone), from, to);
        expect(all).toHaveLength(730);
        const steps: Date[] = [];
        for (let at = nextDue(repeat(cron, zone), from); at && at <= to; at = nextDue(repeat(cron, zone), at)) steps.push(at);
        expect(steps).toEqual(all);
      }
    }
  });
});

describe("checkWhen", () => {
  const check = (when: When, now = "2026-12-07T09:00:00Z") => checkWhen(when, new Date(now));

  test("takes what can be done", () => {
    for (const cron of ["0 9 * * *", "*/5 * * * *", "0,59 9 * * *", "0 0 29 2 *", "0 0 31 1-12 *", "0 9 * * SUN"]) expect(check(repeat(cron, "Asia/Kolkata"))).toBeUndefined();
    expect(check(repeat("0 0 29 2 *"), "2097-01-01T00:00:00Z")).toBeUndefined(); // 2100 has none
    expect(check(once("2026-12-07T09:00:01Z"))).toBeUndefined();
    expect(check({ kind: "event", topic: "slack.*", about: [] })).toBeUndefined();
  });

  test("says in a sentence why something can not be done", () => {
    expect(check(once("2026-12-07T09:00:00Z"))).toBe("This time is over already.");
    expect(check(once("2027-12-07T09:00:00Z", "Mars/Base"))).toMatch(/no time zone "Mars\/Base"/);
    expect(check(repeat("0 9 * * *", ""))).toMatch(/no time zone/);
    for (const cron of ["0 0 30 2 *", "0 0 31 4,6 *"]) expect(check(repeat(cron))).toBe("This date never comes.");
    for (const cron of ["* * * * *", "*/4 * * * *", "0,3 9 * * *", "58,2 * * * *", "0,59 0,23 * * *"]) expect(check(repeat(cron))).toBe("Every 5 minutes is the most often.");
    for (const cron of ["61 * * * *", "* * *", "", "0 9 * * * *", "0 24 * * *", "0 9 0 * *", "0 9 * 13 *", "0 9 * * 8", "0 9 * * funday", "1,,2 9 * * *", "*/0 9 * * *", "9-5 9 * * *", "1/2/3 9 * * *", "-1 9 * * *", "1.5 9 * * *", "0 9 *-3 * *", "@daily"]) {
      expect([cron, check(repeat(cron))]).toEqual([cron, expect.stringContaining("is not a time that repeats")]);
    }
  });
});

test("in words", () => {
  const words = (cron: string, zone = "Asia/Kolkata") => whenInWords(repeat(cron, zone));
  expect(Object.fromEntries([
    "0 9 * * 1-5", "0 9 * * *", "0 9,17 * * 0,6", "30 7 * * mon,thu", "0 9 1,15 * *", "0 9 24 12 *", "0 9 2,3,11 1,6 *", "0 9 1 * 1", "0 9 * 6 1-5",
    "*/15 * * * *", "0 * * * *", "5 * * * *", "0 */2 * * *", "30 */6 * * *", "*/30 9-17 * * 1-5", "0 9-17 * * *", "0 */5 * * *", "*/7 * * * *", "0 9 */2 * *", "nonsense",
  ].map((cron) => [cron, words(cron).replace(" (Kolkata)", "")]))).toEqual({
    "0 9 * * 1-5": "Weekdays at 9:00",
    "0 9 * * *": "Every day at 9:00",
    "0 9,17 * * 0,6": "Weekends at 9:00 and 17:00",
    "30 7 * * mon,thu": "Mondays and Thursdays at 7:30",
    "0 9 1,15 * *": "On the 1st and 15th of every month at 9:00",
    "0 9 24 12 *": "On the 24th of December at 9:00",
    "0 9 2,3,11 1,6 *": "On the 2nd, 3rd and 11th of January and June at 9:00",
    "0 9 1 * 1": "On the 1st of every month and on Mondays at 9:00",
    "0 9 * 6 1-5": "Weekdays in June at 9:00",
    "*/15 * * * *": "Every 15 minutes",
    "0 * * * *": "Every hour",
    "5 * * * *": "Every hour at :05",
    "0 */2 * * *": "Every 2 hours",
    "30 */6 * * *": "Every 6 hours from 0:30 on",
    "*/30 9-17 * * 1-5": "Every 30 minutes from 9:00 to 17:30, weekdays",
    "0 9-17 * * *": "Every hour from 9:00 to 17:00",
    "0 */5 * * *": "Every 5 hours from 0:00 to 20:00",
    "*/7 * * * *": "Cron */7 * * * *",
    "0 9 */2 * *": "Cron 0 9 */2 * *",
    nonsense: "Cron nonsense",
  });
  expect(words("0 9 * * *", "America/New_York")).toBe("Every day at 9:00 (New York)");
  expect(whenInWords(once("2027-01-02T16:00:00Z", "Europe/Berlin"))).toBe("Once, Sat 2 January 2027 at 17:00 (Berlin)");
  expect(whenInWords(once("2027-01-02T16:00:00Z", "Mars/Base"))).toBe("Once, Sat 2 January 2027 at 16:00 (UTC)");
  const event = (topic: string, ...about: string[]) => whenInWords({ kind: "event", topic, about });
  expect(event("github.pull_request.merged", "acme/*")).toBe("When a pull request is merged from acme/*");
  expect(event("slack.*")).toBe("When a Slack message arrives");
  expect(event("slack.*", "!C1", "!C2")).toBe("When a Slack message arrives except C1 or C2");
  expect(event("github.**", "acme/*", "!acme/secret")).toBe("When a GitHub event arrives from acme/*, except acme/secret");
  expect(momentInWords(new Date("2026-12-28T03:30:00Z"), "Asia/Kolkata")).toBe("Mon 28 December, 9:00");
});
