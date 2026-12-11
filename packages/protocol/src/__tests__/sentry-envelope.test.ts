import { describe, expect, test } from "bun:test";
import { REDACTED } from "../observability";
import {
  createSentryReporter,
  errorToSentryExceptions,
  installProcessErrorHandlers,
  parseSentryDsn,
  parseStackFrames,
  retryAfterSeconds,
  type SentryFetch,
} from "../sentry-envelope";

const DSN = "https://publickey123@o42.ingest.sentry.io/4507";

function recorder(status = 200, headers: Record<string, string> = {}) {
  const calls: Array<{ url: string; headers: Record<string, string>; lines: unknown[] }> = [];
  const fetch: SentryFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, lines: init.body.split("\n").map((line) => JSON.parse(line)) });
    return { status, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null } };
  };
  return { calls, fetch };
}

describe("parseSentryDsn", () => {
  test("parses Sentry Cloud and path-prefixed self-hosted DSNs", () => {
    expect(parseSentryDsn(DSN)).toEqual({
      envelopeUrl: "https://o42.ingest.sentry.io/api/4507/envelope/",
      publicKey: "publickey123",
      projectId: "4507",
      dsn: DSN,
    });
    expect(parseSentryDsn("http://key@bugsink.local:8000/sentry/7")?.envelopeUrl).toBe("http://bugsink.local:8000/sentry/api/7/envelope/");
    expect(parseSentryDsn("https://key:legacysecret@host/1")?.dsn).toBe("https://key@host/1");
  });

  test.each([undefined, "", "   ", "not a url", "https://host/1", "https://key@host/", "ftp://key@host/1"])("rejects %p", (dsn) => {
    expect(parseSentryDsn(dsn)).toBeUndefined();
  });
});

describe("stack parsing", () => {
  test("parses V8 / Bun frames oldest-first and marks node_modules as not in-app", () => {
    const stack = [
      "Error: boom",
      "    at inner (/home/alice/helm/src/a.ts:10:5)",
      "    at async outer (/home/alice/helm/node_modules/hono/dist/x.js:2:3)",
      "    at /$bunfs/root/helmd:99:1",
      "    at processTicksAndRejections (native)",
    ].join("\n");
    const frames = parseStackFrames(stack);
    expect(frames.map((f) => f.function)).toEqual(["processTicksAndRejections", undefined, "outer", "inner"]);
    expect(frames[3]).toMatchObject({ filename: "/home/<user>/helm/src/a.ts", lineno: 10, colno: 5, in_app: true });
    expect(frames[2]!.in_app).toBe(false);
    expect(frames[1]).toMatchObject({ filename: "/$bunfs/root/helmd", lineno: 99, in_app: true });
  });

  test("errorToSentryExceptions follows the cause chain (outermost last)", () => {
    const err = new Error("outer", { cause: new TypeError("inner") });
    const values = errorToSentryExceptions(err, { type: "test", handled: false });
    expect(values.map((v) => v.type)).toEqual(["TypeError", "Error"]);
    expect(values[1]!.mechanism).toEqual({ type: "test", handled: false });
    expect(errorToSentryExceptions("just a string")[0]).toMatchObject({ type: "Error", value: "just a string" });
  });
});

describe("createSentryReporter", () => {
  test("is a no-op without a DSN and never calls fetch", async () => {
    const { calls, fetch } = recorder();
    const reporter = createSentryReporter({ dsn: undefined, release: "helmd@1.0.0", fetch });
    expect(reporter.active).toBe(false);
    expect(reporter.captureException(new Error("x"))).toBeUndefined();
    reporter.addBreadcrumb({ message: "x" });
    expect(await reporter.flush()).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("sends a scrubbed envelope with release, tags, breadcrumbs, and auth header", async () => {
    const { calls, fetch } = recorder();
    const reporter = createSentryReporter({
      dsn: DSN, release: "helmd@1.2.3", environment: "production", sdkName: "helm.helmd", tags: { service: "helmd" }, fetch,
      now: () => 1_700_000_000_000, randomId: () => "e".repeat(32),
    });
    reporter.addBreadcrumb({ category: "http", message: "GET https://api.x.dev/a?token=abc", data: { transcript: "my secret words" } });
    const id = reporter.captureException(new Error("failed for sk-ant-api03-AAAAbbbbCCCCdddd1234 at /Users/alice/x"), { extra: { prompt: "hello", ok: 1 } });
    expect(id).toBe("e".repeat(32));
    expect(await reporter.flush()).toBe(true);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url).toBe("https://o42.ingest.sentry.io/api/4507/envelope/");
    expect(call!.headers["Content-Type"]).toBe("application/x-sentry-envelope");
    expect(call!.headers["X-Sentry-Auth"]).toContain("sentry_key=publickey123");
    const [header, item, event] = call!.lines as Array<Record<string, any>>;
    expect(header).toMatchObject({ event_id: "e".repeat(32), dsn: DSN });
    expect(item).toEqual({ type: "event", content_type: "application/json" });
    expect(event!.release).toBe("helmd@1.2.3");
    expect(event!.tags).toEqual({ service: "helmd" });
    expect(event!.sdk.settings.infer_ip).toBe("never");
    expect(event!.exception.values[0].value).toBe(`failed for ${REDACTED} at /Users/<user>/x`);
    expect(event!.exception.values[0].stacktrace.frames.length).toBeGreaterThan(0);
    expect(event!.extra).toEqual({ prompt: REDACTED, ok: 1 });
    expect(event!.breadcrumbs.values[0].message).toBe("GET https://api.x.dev/a");
    expect(event!.breadcrumbs.values[0].data.transcript).toBe(REDACTED);
    const body = JSON.stringify(call!.lines);
    for (const leak of ["my secret words", "token=abc", "sk-ant", "alice", "hello"]) expect(body).not.toContain(leak);
  });

  test("rate-limits repeats and respects the live enabled flag", async () => {
    const { calls, fetch } = recorder();
    let enabled = true;
    const reporter = createSentryReporter({ dsn: DSN, release: "r", fetch, enabled: () => enabled });
    for (let i = 0; i < 10; i += 1) reporter.captureException(new Error("same bug"));
    await reporter.flush();
    expect(calls).toHaveLength(3);
    enabled = false;
    expect(reporter.captureException(new Error("other bug"))).toBeUndefined();
    await reporter.flush();
    expect(calls).toHaveLength(3);
  });

  test("drops noisy errors", async () => {
    const { calls, fetch } = recorder();
    const reporter = createSentryReporter({ dsn: DSN, release: "r", fetch });
    const abort = new Error("The operation was aborted.");
    abort.name = "AbortError";
    reporter.captureException(abort);
    reporter.captureException(new Error("connect ECONNREFUSED 127.0.0.1:4242"));
    await reporter.flush();
    expect(calls).toHaveLength(0);
  });

  test("backs off after a 429 and swallows network failures", async () => {
    let t = 0;
    const { calls, fetch } = recorder(429, { "retry-after": "30" });
    const reporter = createSentryReporter({ dsn: DSN, release: "r", fetch, now: () => t });
    reporter.captureException(new Error("a"));
    await reporter.flush();
    expect(reporter.captureException(new Error("b"))).toBeUndefined();
    t = 31_000;
    expect(reporter.captureException(new Error("c"))).toBeDefined();
    await reporter.flush();
    expect(calls).toHaveLength(2);

    const failing = createSentryReporter({ dsn: DSN, release: "r", fetch: async () => { throw new Error("offline"); } });
    expect(failing.captureException(new Error("x"))).toBeDefined();
    expect(await failing.flush()).toBe(true);
  });

  test("retryAfterSeconds reads X-Sentry-Rate-Limits", () => {
    const h = (v: Record<string, string>) => ({ get: (n: string) => v[n.toLowerCase()] ?? null });
    expect(retryAfterSeconds(200, h({ "x-sentry-rate-limits": "60:error;transaction:key, 10:transaction:org" }))).toBe(60);
    expect(retryAfterSeconds(200, h({ "x-sentry-rate-limits": "60:transaction:key" }))).toBe(0);
    expect(retryAfterSeconds(429, h({}))).toBe(60);
    expect(retryAfterSeconds(200, h({}))).toBe(0);
  });
});

describe("installProcessErrorHandlers", () => {
  function fakeProcess() {
    const listeners: Record<string, (value: unknown) => void> = {};
    const exits: number[] = [];
    return {
      listeners, exits,
      proc: { on: (event: string, listener: (value: unknown) => void) => { listeners[event] = listener; }, exit: (code?: number) => { exits.push(code ?? 0); } },
    };
  }

  test("captures uncaught exceptions / rejections as fatal, flushes, then exits 1", async () => {
    const { calls, fetch } = recorder();
    const reporter = createSentryReporter({ dsn: DSN, release: "r", fetch });
    const { listeners, exits, proc } = fakeProcess();
    const logs: string[] = [];
    installProcessErrorHandlers(reporter, proc as never, { log: (m) => logs.push(m) });
    listeners.unhandledRejection!(new Error("rejected"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(exits).toEqual([1]);
    expect(calls).toHaveLength(1);
    const event = calls[0]!.lines[2] as Record<string, any>;
    expect(event.level).toBe("fatal");
    expect(event.exception.values[0].mechanism).toEqual({ type: "onUncaughtRejection", handled: false });
    expect(logs[0]).toContain("unhandledRejection");
  });

  test("does not install handlers for an inactive reporter", () => {
    const { listeners, proc } = fakeProcess();
    installProcessErrorHandlers(createSentryReporter({ dsn: undefined, release: "r" }), proc as never);
    expect(Object.keys(listeners)).toHaveLength(0);
  });
});
