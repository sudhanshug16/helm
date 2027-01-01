import { describe, expect, test } from "bun:test";
import { detectMoneyField, formatDisplayNumber, statusTone } from "../status-tone";

describe("shared statusTone and money formatting", () => {
  test("maps laundry & operational states consistently for desktop, phone, chat views, and Hub", () => {
    expect(statusTone("washing")).toBe("info");
    expect(statusTone("in_wash")).toBe("info");
    expect(statusTone("picked_up")).toBe("info");
    expect(statusTone("out_for_delivery")).toBe("info");
    expect(statusTone("scheduled")).toBe("info");

    expect(statusTone("ready")).toBe("ok");
    expect(statusTone("delivered")).toBe("ok");
    expect(statusTone("live")).toBe("ok");
    expect(statusTone("completed")).toBe("ok");

    expect(statusTone("pending")).toBe("warn");
    expect(statusTone("waiting")).toBe("warn");
    expect(statusTone("rush")).toBe("warn");
    expect(statusTone("high")).toBe("warn");

    expect(statusTone("cancelled")).toBe("bad");
    expect(statusTone("late")).toBe("bad");
    expect(statusTone("failed")).toBe("bad");
    expect(statusTone("recalled")).toBe("bad");

    expect(statusTone("standard")).toBe("neutral");
    expect(statusTone("withdrawn")).toBe("neutral");
    expect(statusTone("")).toBe("neutral");
  });

  test("detects *_cents fields and formats currency with consistent decimals", () => {
    const cents = detectMoneyField("total_cents", "Total");
    expect(cents).toEqual({ isMoney: true, isCents: true, currency: "USD" });
    expect(formatDisplayNumber(3195, { ...cents, fractionDigits: 2 })).toBe("$31.95");
    expect(formatDisplayNumber(3400, { ...cents, fractionDigits: 2 })).toBe("$34.00");

    const dollars = detectMoneyField("total", "Total");
    expect(dollars).toEqual({ isMoney: true, isCents: false, currency: "USD" });
    expect(formatDisplayNumber(22.5, { ...dollars, fractionDigits: 2 })).toBe("$22.50");

    const bags = detectMoneyField("bags_count", "Bags");
    expect(bags.isMoney).toBe(false);
  });
});
