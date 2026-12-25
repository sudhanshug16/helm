import { expect, test } from "bun:test";
import { parseDate } from "../lib/dates";

test("a date without a time stays on its own day, and timestamps keep their instant", () => {
  const day = parseDate(" 2026-12-18 ");
  expect([day.getFullYear(), day.getMonth(), day.getDate(), day.getHours()]).toEqual([2026, 11, 18, 0]);
  expect(parseDate("2026-12-18T10:00:00Z").toISOString()).toBe("2026-12-18T10:00:00.000Z");
});
