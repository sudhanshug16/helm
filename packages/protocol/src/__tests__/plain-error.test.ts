import { describe, expect, test } from "bun:test";
import { looksTechnicalError, plainErrorMessage, toPlainError } from "../plain-error";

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

  test("translates Hub network errors without leaking ECONNREFUSED", () => {
    const res = toPlainError(
      new Error("ECONNREFUSED: Unable to connect. Is the computer able to access the url?"),
      { subject: "your company Hub", isHub: true },
    );
    expect(res.kind).toBe("server_away");
    expect(res.message).toBe("Could not reach your company Hub right now. Check your connection or try again shortly.");
    expect(res.message).not.toContain("ECONNREFUSED");
    expect(res.details).toContain("ECONNREFUSED");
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
