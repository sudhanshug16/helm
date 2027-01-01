import { describe, expect, test } from "bun:test";
import { encodePhonePairUri, parsePhonePairInput } from "../mesh";
import { formatCompanyServerDown, looksTechnicalError, plainErrorMessage, toPlainError } from "../plain-error";

describe("shared plain-English error wording", () => {
  test("translates MCP HTTP 500, JSON-RPC, SQL, and path errors into plain words with raw details separate", () => {
    for (const raw of [
      "MCP HTTP 500 for tools/call",
      "MCP tools/call failed: Internal error: unhandled NullPointerException in OrderServiceImpl.java:412",
      "SQLITE_BUSY: database is locked at /srv/laundry/db.ts:88",
      "Internal Server Error: ECONNRESET pg pool 10.0.0.4:5432",
    ]) {
      expect(looksTechnicalError(raw)).toBe(true);
      const res = toPlainError(raw, { subject: "Suds & Fold" });
      expect(res.message).toContain("Suds & Fold");
      expect(res.message).not.toMatch(/MCP|tools\/call|500|NullPointerException|SQLITE_BUSY|\/srv\/laundry|10\.0\.0\.4/i);
      expect(res.details).toContain(raw.slice(0, 20));
    }
  });

  test("translates company server network and 503 JSON errors into one shared message with last contact", () => {
    const res = toPlainError(
      new Error("ECONNREFUSED: Unable to connect. Is the computer able to access the url?"),
      { isHub: true },
    );
    expect(res.kind).toBe("server_away");
    expect(res.message).toBe("Your company's server isn't answering. Your own work goes on.");
    expect(res.message).not.toContain("ECONNREFUSED");
    expect(res.details).toContain("ECONNREFUSED");

    const raw503 = 'hub GET /api/me failed (503): {"error":"Service temporarily unavailable"}';
    expect(looksTechnicalError(raw503)).toBe(true);
    const localTs = new Date(2027, 0, 2, 12, 4, 0).toISOString();
    const down = toPlainError(raw503, { isHub: true, lastContactAt: localTs });
    expect(down.kind).toBe("server_away");
    expect(down.message).toBe("Your company's server isn't answering. Your own work goes on. Last contact 12:04.");
    expect(down.message).not.toContain("503");
    expect(down.message).not.toContain("{");
    expect(down.details).toContain("hub GET /api/me failed (503)");
    expect(formatCompanyServerDown(localTs)).toBe("Your company's server isn't answering. Your own work goes on. Last contact 12:04.");
    expect(formatCompanyServerDown(null)).toBe("Your company's server isn't answering. Your own work goes on.");
  });

  test("encodes and parses one-time phone QR pairing links and raw codes, rejecting old helm-mesh: codes", () => {
    const uri = encodePhonePairUri({ url: "http://100.64.0.10:4242", ticket: "pt_one_time_ticket_1234", podName: "Work Mac" });
    expect(uri.startsWith("helm://pair?code=")).toBe(true);
    expect(parsePhonePairInput(uri)).toEqual({ url: "http://100.64.0.10:4242", ticket: "pt_one_time_ticket_1234", podName: "Work Mac" });
    expect(parsePhonePairInput("https://hub.example.com/join#abc")).toBeUndefined();
    expect(parsePhonePairInput("helm-mesh:eyJ1cmwiOiJodHRwOi8vMTI3LjAuMC4xOjQyNDIifQ")).toBeUndefined();
  });

  test("translates disk full and filesystem errors into plain words", () => {
    const full = toPlainError(new Error("ENOSPC: no space left on device, write"));
    expect(full.message).toContain("This computer's disk is full");
    expect(full.details).toContain("ENOSPC");

    const eisdir = toPlainError(new Error("EISDIR: illegal operation on a directory, rename '/tmp/a.tmp' -> '/tmp/action-ledger.json'"));
    expect(eisdir.message).toContain("This computer's disk is full");
    expect(eisdir.message).not.toContain("EISDIR");
    expect(eisdir.details).toContain("EISDIR");
  });

  test("redacts tokens from technical details and preserves plain non-technical messages", () => {
    const withSecret = toPlainError("MCP HTTP 500 with Bearer secret_token_1234567890", { subject: "Orders" });
    expect(withSecret.details).toContain("Bearer [redacted]");
    expect(withSecret.details).not.toContain("secret_token_1234567890");

    const plain = plainErrorMessage("Order #31 is already closed. (fields: order_id, status)");
    expect(plain).toBe("Order #31 is already closed.");
  });
});
