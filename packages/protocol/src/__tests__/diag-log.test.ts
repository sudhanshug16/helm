import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DiagRing, formatDiagEntry, isHelmSecret, makeDiagEntry, parseDiagJsonl, redactDiagEntry, redactDiagText, redactDiagValue,
  RotatingDiagLog, toDiagArea, type DiagLogEntry, type DiagLogFs,
} from "../diag-log";
import { openDiagLog } from "../diag-log-node";

/** In-memory DiagLogFs (byte-accurate for ASCII). */
function memFs() {
  const files = new Map<string, string>();
  const fs: DiagLogFs = {
    mkdirp: () => {},
    append: (path, data) => { files.set(path, (files.get(path) ?? "") + data); },
    size: (path) => Buffer.byteLength(files.get(path) ?? ""),
    rename: (from, to) => { files.set(to, files.get(from) ?? ""); files.delete(from); },
    readTail: (path, maxBytes) => { const text = files.get(path) ?? ""; return text.slice(Math.max(0, text.length - maxBytes)); },
  };
  return { fs, files };
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "helm-diag-")); dirs.push(dir); return dir; };

describe("redaction", () => {
  test("strips bearer tokens, provider keys, JWTs and helm tokens from text", () => {
    const text = [
      "Authorization: Bearer abcDEF123456.xyz",
      "openai sk-proj-AAAAAAAAAAAAAAAAAAAA anthropic sk-ant-api03-BBBBBBBBBBBBBBBB",
      "google AIzaSyA1234567890abcdefghijk github ghp_ABCDEFGHIJKLMNOPQRSTUV pat github_pat_11ABCDEFGHIJKLMNOP_xyz",
      "slack xoxb-1234-5678-abcdefgh helm helm_live_0123456789abcdef",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N",
    ].join("\n");
    const out = redactDiagText(text);
    for (const secret of ["abcDEF123456", "sk-proj-", "sk-ant-", "AIzaSy", "ghp_", "github_pat_", "xoxb-", "helm_live", "eyJhbGci"]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("Bearer [redacted]");
  });

  test("keeps Helm tool names and tags readable while redacting real helm_ tokens", () => {
    const names = [
      "helm_browser_action", "helm_browser_open", "helm_browser_close", "helm_browser_tabs", "helm_thread_send", "helm_thread_reply",
      "helm_task_get", "helm_task_create", "helm_debug_chat", "helm_user_activity", "helm_dictation_dictionary_add",
      "helm_handoff", "helm_hub_info", "helm_point_context",
    ];
    const text = `called ${names.join(", ")} and <helm_point_context>page</helm_point_context> then mcp__helm__helm_task_get`;
    expect(redactDiagText(text)).toBe(text);
    for (const name of names) expect(isHelmSecret(name)).toBe(false);

    const tokens = [
      "helm_live_0123456789abcdef",
      "helm_0123456789abcdef0123456789abcdef",
      "helm_Zx9-Qa_3kLmN0pR7sTuVwXyZ12345abcdeFGHIJ",
      "helm_test_01JABCDEFGHJKMNPQRSTVWXYZ0",
      "helm_pat_12345678901234",
      "helm_sk_abcdefghijklmnopqrstuvwxyzabcd",
    ];
    for (const token of tokens) {
      expect(isHelmSecret(token)).toBe(true);
      const out = redactDiagText(`token ${token} used by helm_thread_send`);
      expect(out).toBe("token [redacted] used by helm_thread_send");
    }
    // Structured values: tool names survive, token-looking strings do not.
    expect(redactDiagValue({ tool: "helm_browser_action", note: "key helm_live_0123456789abcdef" }))
      .toEqual({ tool: "helm_browser_action", note: "key [redacted]" });
  });

  test("strips bare Helm Hub and Groq keys but keeps ordinary names that share the prefix", () => {
    const keys = [
      "hk_q7Zt-3_xLw0Vb9NfKd2RsYpGmTe5uJhAcXiO8vQnBkE", "hka_-9fKd2RsYpGmTe5uJhAcXiO8vQnBkEq7Zt3xLw0VbN_",
      "hk_supersecretkey123", "gsk_FakeKeyForTests1",
    ];
    for (const key of keys) expect(redactDiagText(`GET /api/me 401 key ${key}, retrying`)).toBe("GET /api/me 401 key [redacted], retrying");
    expect(redactDiagValue({ note: `hub said ${keys[0]}` })).toEqual({ note: "hub said [redacted]" });
    const names = "hk_region_settings gsk_model_picker_open hk_ gsk_… task_hk_notes";
    expect(redactDiagText(names)).toBe(names);
  });

  test("drops URL query strings, fragments and credentials but keeps scheme, host and path", () => {
    expect(redactDiagText("GET https://api.example.com/v1/items?token=abc&page=2#frag failed"))
      .toBe("GET https://api.example.com/v1/items?[redacted]#[redacted] failed");
    expect(redactDiagText("ws://user:pa55@127.0.0.1:4242/api/stream?x=1")).toBe("ws://127.0.0.1:4242/api/stream?[redacted]");
    expect(redactDiagText("set api_key=abc123 and password=hunter2")).toBe("set api_key=[redacted] and password=[redacted]");
    expect(redactDiagText("https://example.com/plain/path")).toBe("https://example.com/plain/path");
  });

  test("strips home-directory user names and emails", () => {
    expect(redactDiagText("/Users/alice/Library/Application Support/Helm/logs")).toBe("/Users/<user>/Library/Application Support/Helm/logs");
    expect(redactDiagText("spawn /home/bob/.helm/bin/helmd")).toBe("spawn /home/<user>/.helm/bin/helmd");
    expect(redactDiagText("C:\\Users\\carol\\AppData\\Roaming\\Helm")).toBe("C:\\Users\\<user>\\AppData\\Roaming\\Helm");
    expect(redactDiagText("signed in as dana@example.com")).toBe("signed in as <email>");
  });

  test("redacts sensitive keys deeply, keeping only lengths and numeric metadata", () => {
    const out = redactDiagValue({
      transcript: "hello world", prompt: "secret plan", clipboard: "copied", apiKey: "k", authorization: "Bearer x", cookie: "a=b", password: "p",
      nested: { token: "t0k3n", list: [{ secret: "s" }], promptChars: 42, tokensIn: 1200 },
      ok: "Visible message",
    }) as Record<string, any>;
    expect(out.transcript).toBe("[redacted 11 chars]");
    expect(out.prompt).toBe("[redacted 11 chars]");
    expect(out.clipboard).toBe("[redacted 6 chars]");
    expect(out.apiKey).toBe("[redacted 1 chars]");
    expect(out.authorization).toBe("[redacted 8 chars]");
    expect(out.cookie).toBe("[redacted 3 chars]");
    expect(out.password).toBe("[redacted 1 chars]");
    expect(out.nested.token).toBe("[redacted 5 chars]");
    expect(out.nested.list[0].secret).toBe("[redacted 1 chars]");
    expect(out.nested.promptChars).toBe(42);
    expect(out.nested.tokensIn).toBe(1200);
    expect(out.ok).toBe("Visible message");
    expect(JSON.stringify(out)).not.toMatch(/hello world|secret plan|t0k3n/);
  });

  test("bounds huge values and serializes errors", () => {
    const out = redactDiagValue({ big: "x".repeat(5_000), arr: Array.from({ length: 80 }, (_, i) => i), err: new Error("boom at /Users/eve/x") }) as Record<string, any>;
    expect(out.big.length).toBeLessThan(2_100);
    expect(out.arr).toHaveLength(51);
    expect(out.err).toEqual({ name: "Error", message: "boom at /Users/<user>/x" });
  });

  test("redaction is idempotent and entries keep their shape", () => {
    const entry = makeDiagEntry("warn", "mcp", "call https://x.dev/a?b=c failed", { authorization: "Bearer zzzzzzzzzz", serverId: "gh" }, new Date("2026-01-01T00:00:00Z"));
    expect(entry).toEqual({ ts: "2026-01-01T00:00:00.000Z", level: "warn", area: "mcp", msg: "call https://x.dev/a?[redacted] failed", data: { authorization: "[redacted 17 chars]", serverId: "gh" } });
    expect(redactDiagEntry(redactDiagEntry(entry))).toEqual(entry);
    expect(toDiagArea("focus")).toBe("focus");
    expect(toDiagArea("nope")).toBe("app");
    expect(formatDiagEntry(entry)).toBe('2026-01-01T00:00:00.000Z WARN  mcp         call https://x.dev/a?[redacted] failed {"authorization":"[redacted 17 chars]","serverId":"gh"}');
  });
});

describe("RotatingDiagLog", () => {
  const entry = (i: number, pad = 0): DiagLogEntry => ({ ts: new Date(1_700_000_000_000 + i).toISOString(), level: "info", area: "app", msg: `e${i}${"x".repeat(pad)}` });

  test("rotates to .prev at the size limit and never exceeds 2 × maxBytes", () => {
    const { fs, files } = memFs();
    const log = new RotatingDiagLog({ fs, dir: "/logs", file: "/logs/main.jsonl", prevFile: "/logs/main.prev.jsonl", maxBytes: 2_048 });
    for (let i = 0; i < 500; i++) {
      log.write(entry(i, 40));
      const current = fs.size("/logs/main.jsonl");
      const prev = fs.size("/logs/main.prev.jsonl");
      expect(current).toBeLessThanOrEqual(2_048);
      expect(prev).toBeLessThanOrEqual(2_048);
    }
    expect(files.has("/logs/main.prev.jsonl")).toBe(true);
    expect([...files.keys()].sort()).toEqual(["/logs/main.jsonl", "/logs/main.prev.jsonl"]);
    // The newest entries survive, oldest first, spanning .prev + current.
    const ids = (entries: DiagLogEntry[]) => entries.map((e) => Number(e.msg.slice(1, e.msg.indexOf("x"))));
    const all = log.tail(1_000);
    const perFile = Math.floor(2_048 / (JSON.stringify(entry(499, 40)).length + 1));
    expect(all.length).toBeGreaterThan(perFile); // spans .prev + current
    expect(all.length).toBeLessThanOrEqual(2 * perFile + 2);
    expect(ids(all)).toEqual(Array.from({ length: all.length }, (_, i) => 500 - all.length + i));
    expect(ids(log.tail(5))).toEqual([495, 496, 497, 498, 499]);
  });

  test("tail reads across .prev + current in order and skips torn / corrupt lines", () => {
    const { fs, files } = memFs();
    const line = (i: number) => JSON.stringify(entry(i));
    files.set("/l/h.prev.jsonl", `${line(1)}\n{"ts":"broken\n${line(2)}\nnot json at all\n`);
    files.set("/l/h.jsonl", `${line(3)}\n\n${line(4)}\n{"ts":"2026-01-01T00:00:00.000Z","level":"info","area":"app","msg":"torn`);
    const log = new RotatingDiagLog({ fs, dir: "/l", file: "/l/h.jsonl", prevFile: "/l/h.prev.jsonl" });
    expect(log.tail(10).map((e) => e.msg)).toEqual(["e1", "e2", "e3", "e4"]);
    expect(log.tail(2).map((e) => e.msg)).toEqual(["e3", "e4"]);
    expect(log.tail(0)).toEqual([]);
    // Foreign JSON (valid JSON, wrong shape) is ignored too.
    expect(parseDiagJsonl('{"hello":"world"}\n' + line(9))).toHaveLength(1);
  });

  test("a new process starts on a fresh line after a torn write", () => {
    const { fs, files } = memFs();
    files.set("/l/h.jsonl", `${JSON.stringify(entry(1))}\n{"ts":"torn`);
    const log = new RotatingDiagLog({ fs, file: "/l/h.jsonl" });
    log.write(entry(2));
    expect(log.tail(10).map((e) => e.msg)).toEqual(["e1", "e2"]);
  });

  test("redacts on write: secrets never touch disk", () => {
    const { fs, files } = memFs();
    const log = new RotatingDiagLog({ fs, file: "/l/h.jsonl" });
    log.info("dictation", "transcribed via https://api.x.ai/v1?key=SECRET", { transcript: "my diary", provider: "groq", token: "sk-abcdefghijklmnop" });
    const raw = files.get("/l/h.jsonl")!;
    expect(raw).not.toContain("SECRET");
    expect(raw).not.toContain("my diary");
    expect(raw).not.toContain("sk-abcdefghijklmnop");
    expect(log.tail(1)[0]?.data).toEqual({ transcript: "[redacted 8 chars]", provider: "groq", token: "[redacted 19 chars]" });
  });

  test("oversized entries keep their message but drop data; fs failures never throw", () => {
    const { fs, files } = memFs();
    const log = new RotatingDiagLog({ fs, file: "/l/h.jsonl", maxLineBytes: 512 });
    log.info("app", "huge", { blob: Array.from({ length: 40 }, () => "y".repeat(100)) });
    expect(log.tail(1)[0]).toMatchObject({ msg: "huge", data: { truncated: true } });
    expect(files.get("/l/h.jsonl")!.length).toBeLessThan(600);

    const broken = new RotatingDiagLog({ fs: { ...fs, append: () => { throw new Error("EROFS"); } }, file: "/l/x.jsonl" });
    expect(() => broken.error("app", "still fine")).not.toThrow();
  });

  test("memory-only log keeps a bounded ring", () => {
    const log = new RotatingDiagLog({ memory: 5 });
    expect(log.persistent).toBe(false);
    for (let i = 0; i < 12; i++) log.write(entry(i));
    expect(log.tail(100).map((e) => e.msg)).toEqual(["e7", "e8", "e9", "e10", "e11"]);
    const ring = new DiagRing(3);
    for (let i = 0; i < 5; i++) ring.push(entry(i));
    expect(ring.entries().map((e) => e.msg)).toEqual(["e2", "e3", "e4"]);
    expect(ring.entries(1).map((e) => e.msg)).toEqual(["e4"]);
  });

  test("node adapter: real files rotate, stay capped, and tail across both", () => {
    const dir = join(tmp(), "logs");
    const log = openDiagLog(dir, "helmd", { maxBytes: 4_096 });
    for (let i = 0; i < 400; i++) log.info("harness", `turn ${i}`, { harness: "codex", code: 0, durationMs: i });
    const current = join(dir, "helmd.jsonl");
    const prev = join(dir, "helmd.prev.jsonl");
    expect(existsSync(prev)).toBe(true);
    expect(statSync(current).size).toBeLessThanOrEqual(4_096);
    expect(statSync(prev).size).toBeLessThanOrEqual(4_096);
    const tail = log.tail(1_000);
    const currentCount = readFileSync(current, "utf8").split("\n").filter(Boolean).length;
    expect(tail.length).toBe(currentCount + readFileSync(prev, "utf8").split("\n").filter(Boolean).length);
    expect(tail.length).toBeGreaterThan(currentCount);
    expect(tail.map((e) => e.msg)).toEqual(Array.from({ length: tail.length }, (_, i) => `turn ${400 - tail.length + i}`));
    expect(log.tail(3).map((e) => e.msg)).toEqual(["turn 397", "turn 398", "turn 399"]);
    // A crash mid-line, then a new process appends cleanly.
    appendFileSync(current, '{"ts":"2026');
    const reopened = openDiagLog(dir, "helmd", { maxBytes: 4_096 });
    reopened.warn("app", "after crash");
    expect(reopened.tail(2).map((e) => e.msg)).toEqual(["turn 399", "after crash"]);
    expect(readFileSync(current, "utf8").split("\n").filter(Boolean).at(-1)).toContain("after crash");
  });

  test("node adapter tolerates a missing directory and a foreign file", () => {
    const dir = tmp();
    writeFileSync(join(dir, "main.jsonl"), "garbage\n\u0000\u0000\n");
    const log = openDiagLog(dir, "main");
    expect(log.tail(5)).toEqual([]);
    log.info("focus", "main window focused");
    expect(log.tail(5).map((e) => e.msg)).toEqual(["main window focused"]);
    expect(openDiagLog(join(dir, "nope", "deeper"), "x").tail(5)).toEqual([]);
  });
});
