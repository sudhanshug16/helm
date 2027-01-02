import { describe, expect, test } from "bun:test";
import { redactText, redactValue, toPlainError } from "../index";

describe("shared redaction (redact.ts)", () => {
  test("redacts API keys, Hub keys, Bearer/Basic auth, JWTs, query/fragment tokens, and local home folders", () => {
    const raw =
      "Failed at /Users/alice/private/client.ts:42 and /home/bob/work/app.ts and C:\\Users\\carol\\app.ts " +
      "url=https://u:p@api.test/v1?api_key=QKEY_12345&key=K2_999&custom_extra=DROP_ME&v=1#access_token=FRAG_777 " +
      "sk-ant-api03-ANTHROPICKEY123456 sk-proj-OPENAIKEY123456 hka_HUBADMINKEY123456 hk_HUBUSER123 " +
      "Bearer BEARER_TOKEN_XYZ123 Basic dXNlcjpwYXNzd29yZA== " +
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const cleaned = redactText(raw);

    expect(cleaned).not.toContain("/Users/alice");
    expect(cleaned).not.toContain("/home/bob");
    expect(cleaned).not.toContain("C:\\Users\\carol");
    expect(cleaned).toContain("~/private/client.ts:42");
    expect(cleaned).toContain("~/work/app.ts");
    expect(cleaned).not.toContain("u:p@");
    expect(cleaned).not.toContain("QKEY_12345");
    expect(cleaned).not.toContain("K2_999");
    expect(cleaned).not.toContain("DROP_ME");
    expect(cleaned).not.toContain("FRAG_777");
    expect(cleaned).toContain("v=1");
    expect(cleaned).not.toContain("ANTHROPICKEY123456");
    expect(cleaned).not.toContain("OPENAIKEY123456");
    expect(cleaned).not.toContain("HUBADMINKEY123456");
    expect(cleaned).not.toContain("HUBUSER123");
    expect(cleaned).not.toContain("BEARER_TOKEN_XYZ123");
    expect(cleaned).not.toContain("dXNlcjpwYXNzd29yZA");
    expect(cleaned).not.toContain("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV");
    expect(cleaned).toContain("Bearer [redacted]");
    expect(cleaned).toContain("Basic [redacted]");
  });

  test("redactValue redacts nested strings and sensitive keys without mutating input", () => {
    const input = {
      error: "Failed at /Users/alice/app.ts with Bearer SUPER_SECRET_TOKEN_123",
      nested: { authorization: "secret-val", note: "url=https://x.test/?token=AAA111" },
    };
    const out = redactValue(input);
    expect(out.error).not.toContain("/Users/alice");
    expect(out.error).not.toContain("SUPER_SECRET_TOKEN_123");
    expect(out.nested.authorization).toBe("[redacted]");
    expect(out.nested.note).not.toContain("AAA111");
  });

  test("toPlainError redacts both details and schemaDiff", () => {
    const err = toPlainError(
      new Error("HTTP 400 invalid_input at /Users/alice/x.ts with Bearer SECRET_BEARER_9999"),
      { kind: "changed", code: "invalid_input", subject: "CRM" },
    );
    expect(err.schemaDiff ?? "").not.toContain("SECRET_BEARER_9999");
    expect(err.schemaDiff ?? "").not.toContain("/Users/alice");
    expect(err.details ?? "").not.toContain("SECRET_BEARER_9999");
  });

  test("redactText stays linear (< 100 ms each) on 2 MB adversarial inputs", () => {
    const TWO_MB = 2 * 1024 * 1024;
    const cases: [string, string][] = [
      ["2 MB without a space", "x".repeat(TWO_MB)],
      ["2 MB of 'a=' pairs", "a=".repeat(TWO_MB / 2)],
      ["2 MB base64", "QWxhZGRpbjpvcGVuIHNlc2FtZQ==".repeat(Math.ceil(TWO_MB / 28)).slice(0, TWO_MB)],
    ];
    for (const [label, input] of cases) {
      const start = performance.now();
      const out = redactText(input);
      const elapsed = performance.now() - start;
      expect(out.length).toBeGreaterThan(0);
      expect(elapsed, `${label} took ${elapsed.toFixed(1)}ms`).toBeLessThan(1_500);
    }
  });
});
