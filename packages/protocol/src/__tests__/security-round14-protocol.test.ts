import { describe, expect, test } from "bun:test";
import { cleanChatTitle, cleanDeviceName, cleanName, redactChatDebugText, redactText, sanitizeDisplayName } from "../index";

describe("Round 14 protocol security — unfinished secret redaction & unified name cleaning", () => {
  test("redacts unfinished PEM private keys and truncated secrets at the cut in both redactText and redactChatDebugText", () => {
    const truncatedPem =
      "Here is the key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtFAKEKEYMATERIAL1234567890";
    const truncatedPemHeader = "Key start: -----BEGIN EC PRIVATE KEY";
    const truncatedJwt = "Token: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY";
    const truncatedAws = "AWS key AKIAIOSFODNN7E";
    const truncatedOpenAi = "Key sk-proj-abc123";
    const truncatedBearer = "Authorization: Bearer tok";
    const truncatedQuoted = '{"api_key": "super_secret_cut_off';

    for (const fn of [redactText, redactChatDebugText]) {
      expect(fn(truncatedPem)).not.toContain("MIIEpAIBAAKCAQEAt");
      expect(fn(truncatedPem)).toContain("[redacted private key]");

      expect(fn(truncatedPemHeader)).toContain("[redacted private key]");

      expect(fn(truncatedJwt)).not.toContain("eyJzdWIi");
      expect(fn(truncatedJwt)).toContain("[redacted]");

      expect(fn(truncatedAws)).not.toContain("AKIAIOSFODNN7E");
      expect(fn(truncatedAws)).toContain("[redacted]");

      expect(fn(truncatedOpenAi)).not.toContain("abc123");
      expect(fn(truncatedBearer)).not.toContain("tok");

      expect(fn(truncatedQuoted)).not.toContain("super_secret_cut_off");
    }

    // Normal prose stays intact.
    expect(redactText("Deploy finished in 4s on main.")).toBe("Deploy finished in 4s on main.");
  });

  test("cleanName strips control chars, line breaks, ANSI escapes, and BiDi overrides and backs cleanDeviceName/sanitizeDisplayName/cleanChatTitle", () => {
    const hostile = "Alpha\r\n\t\x1b[31mRED\x1b[0m\x1b]0;title\x07\u202efdp.exe\u2066iso\u2069\x00\x7f\u0085Beta";
    const cleaned = cleanName(hostile);
    expect(cleaned).toBe("Alpha REDfdp.exeiso Beta");
    expect(cleaned).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\ufeff]/);
    expect(cleanDeviceName(hostile)).toBe(cleaned);
    expect(sanitizeDisplayName(hostile)).toBe(cleaned);

    const titled = cleanChatTitle("\x1b[31mDeploy\x1b[0m\u202egnp.exe\x00");
    expect(titled).toBe("Deploygnp.exe");

    // Control-only input collapses to empty string.
    expect(cleanName("\r\n\t\x00\x1b[31m\x1b[0m\u202e")).toBe("");
  });
});
