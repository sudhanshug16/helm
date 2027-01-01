import { describe, expect, test } from "bun:test";
import { cronMatches, matchesEvent, parseCron, topicMatches, When } from "../index";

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

test("cron: 5 fields with ranges, steps and names; of day of month and day of week one is enough", () => {
  const at = (iso: string) => new Date(iso);
  expect(cronMatches("*/15 9-17 * * mon-fri", at("2026-12-07T09:30:00Z"))).toBe(true); // Monday
  expect(cronMatches("*/15 9-17 * * mon-fri", at("2026-12-06T09:30:00Z"))).toBe(false); // Sunday
  expect(cronMatches("0 0 1 * 0", at("2026-12-06T00:00:00Z"))).toBe(true); // Sunday, not the 1st
  expect(cronMatches("@daily", at("2026-12-07T00:00:00Z"))).toBe(true);
  expect(cronMatches("0 9 * * *", at("2026-12-07T14:00:00Z"), "America/New_York")).toBe(true);
  expect(() => parseCron("61 * * * *")).toThrow();
  expect(() => parseCron("* * *")).toThrow();
});
