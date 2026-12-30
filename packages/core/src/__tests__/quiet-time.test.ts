import { expect, test } from "bun:test";
import { HelmCore } from "../core";

test("quiet time is stored, and an unknown timezone is rejected", () => {
  const core = new HelmCore();
  expect(core.setQuietTime({ enabled: true, timezone: "Asia/Kolkata", startHour: 22, endHour: 8 }).timezone).toBe("Asia/Kolkata");
  expect(core.getQuietTime()).toMatchObject({ enabled: true, startHour: 22, endHour: 8 });
  expect(() => core.setQuietTime({ enabled: true, timezone: "invalid/timezone" })).toThrow("valid timezone");
  expect(core.getQuietTime()).toMatchObject({ timezone: "Asia/Kolkata" });
  core.close();
});
