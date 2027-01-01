import { describe, expect, test } from "bun:test";
import { cleanAddressSecrets, cleanAddressesInText, refuseAddressSecrets } from "../index";

describe("Shared URL secret refusal and cleaning", () => {
  test("refuses and cleans userinfo, fragments, and non-allowlisted query params while keeping harmless params", () => {
    const bad = "https://user:pass@api.vendor.test/mcp?v=2&key=SECRET_KEY_123&sig=ABC#access_token=FRAG_777";
    const cleaned = cleanAddressSecrets(bad);
    expect(cleaned.hadSecrets).toBe(true);
    expect(cleaned.cleanedUrl).toBe("https://api.vendor.test/mcp?v=2");

    const refusal = refuseAddressSecrets(bad, "connection URL");
    expect(refusal).toContain("sign in on your own computer");

    // Harmless params with normal values pass cleanly
    const good = "https://api.vendor.test/mcp?version=2026-01&region=us&mode=readonly";
    expect(cleanAddressSecrets(good).hadSecrets).toBe(false);
    expect(refuseAddressSecrets(good, "connection URL")).toBeNull();

    // Even a harmless param name is refused if its value looks like a secret token
    const smuggled = "https://api.vendor.test/mcp?id=sk-live-abcdef0123456789";
    expect(cleanAddressSecrets(smuggled).hadSecrets).toBe(true);
    expect(cleanAddressSecrets(smuggled).cleanedUrl).toBe("https://api.vendor.test/mcp");
  });

  test("cleans URLs inside error details and logs consistently", () => {
    const msg = "POST https://api.vendor.test/mcp?key=SECRET_999&v=1#tok=AAA failed with 500.";
    expect(cleanAddressesInText(msg)).toBe("POST https://api.vendor.test/mcp?v=1 failed with 500.");
  });
});
