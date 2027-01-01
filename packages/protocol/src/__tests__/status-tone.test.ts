import { describe, expect, test } from "bun:test";
import {
  currencyFractionDigits,
  detectMoneyField,
  formatDisplayNumber,
  readCurrencyFromRecord,
  statusTone,
} from "../status-tone";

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

  test("never invents a currency when unknown; still divides *_cents and formats with 2 decimals", () => {
    const unknown = detectMoneyField("total_cents", "Total");
    expect(unknown).toEqual({ isMoney: true, isCents: true, fractionDigits: 2, minorDivisor: 100 });
    expect(unknown.currency).toBeUndefined();
    expect(formatDisplayNumber(3195, { ...unknown, locale: "en-US" })).toBe("31.95");
    expect(formatDisplayNumber(10000050, { ...unknown, locale: "en-IN" })).toBe("1,00,000.50");

    const plainTotal = detectMoneyField("amount", "Order amount");
    expect(plainTotal.isMoney).toBe(true);
    expect(plainTotal.currency).toBeUndefined();
    expect(formatDisplayNumber(450, { ...plainTotal, locale: "en-US" })).toBe("450.00");

    const bags = detectMoneyField("bags_count", "Bags");
    expect(bags.isMoney).toBe(false);
  });

  test("handles INR, JPY (0 decimals), KWD (3 decimals), and regional separators (en-IN vs en-US)", () => {
    // INR with en-IN lakh/crore grouping
    const inr = detectMoneyField("total_paise", "Total", "INR");
    expect(inr).toEqual({ isMoney: true, isCents: true, currency: "INR", fractionDigits: 2, minorDivisor: 100 });
    expect(formatDisplayNumber(10000050, { ...inr, locale: "en-IN" })).toBe("₹1,00,000.50");

    // Plain large number respects person's region (en-IN vs en-US)
    expect(formatDisplayNumber(100000, { locale: "en-IN" })).toBe("1,00,000");
    expect(formatDisplayNumber(100000, { locale: "en-US" })).toBe("100,000");

    // JPY: zero decimal places
    expect(currencyFractionDigits("JPY")).toBe(0);
    const jpy = detectMoneyField("price_jpy", "Price");
    expect(jpy).toEqual({ isMoney: true, isCents: false, currency: "JPY", fractionDigits: 0, minorDivisor: 1 });
    expect(formatDisplayNumber(1200, { ...jpy, locale: "en-US" })).toBe("¥1,200");

    // KWD: three decimal places, *_fils divided by 1000
    expect(currencyFractionDigits("KWD")).toBe(3);
    const kwd = detectMoneyField("total_fils", "Total", "KWD");
    expect(kwd).toEqual({ isMoney: true, isCents: true, currency: "KWD", fractionDigits: 3, minorDivisor: 1000 });
    const kwdFormatted = formatDisplayNumber(12345, { ...kwd, locale: "en-US" });
    expect(kwdFormatted).toContain("12.345");
    expect(kwdFormatted).toContain("KWD");

    // Explicit currency from column config, record currency_code, or schema description
    expect(detectMoneyField("total", "Total", undefined, { columnCurrency: "EUR" }).currency).toBe("EUR");
    expect(detectMoneyField("total_cents", "Total", readCurrencyFromRecord({ currency_code: "gbp" })).currency).toBe("GBP");
    expect(detectMoneyField("total_cents", "Total", undefined, { schemaHint: "Order total in Indian rupees (INR)" }).currency).toBe("INR");
    expect(detectMoneyField("total_usd", "Total ($)").currency).toBe("USD");
  });
});
