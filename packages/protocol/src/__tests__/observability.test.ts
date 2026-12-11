import { describe, expect, test } from "bun:test";
import {
  REDACTED,
  createEventRateLimiter,
  isNoisyErrorEvent,
  isSensitiveKey,
  normalizeErrorMessage,
  resolveSentryDsn,
  scrubSensitiveText,
  scrubSentryEvent,
  sentryEventFingerprint,
  telemetryDisabledByEnv,
} from "../observability";

const errorEvent = (type: string, value: string, frame: Record<string, unknown> = { filename: "app:///dist/main.js", function: "run", lineno: 10 }) => ({
  exception: { values: [{ type, value, stacktrace: { frames: [{ filename: "app:///dist/vendor.js", function: "outer", lineno: 1 }, frame] } }] },
});

describe("scrubSensitiveText", () => {
  test.each([
    ["Authorization: Bearer abcDEF123456.xyz", "Bearer abc"],
    ["key sk-ant-api03-AAAAbbbbCCCCdddd1234", "sk-ant-api03"],
    ["openai sk-proj-abcdefghijklmnopqrstuvwxyz012345", "sk-proj-abc"],
    ["gemini AIzaSyA1234567890abcdefghijklmnopqrs", "AIzaSy"],
    ["gh ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abc"],
    ["gh github_pat_11ABCDEFG0123456789_abcdefghijklmnop", "github_pat_11"],
    ["slack xoxb-1234567890-abcdefghij", "xoxb-1234"],
    ["slack xoxp-1234567890-abcdefghij", "xoxp-1234"],
    ["helm helm_0123456789abcdefghij", "helm_0123"],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlLXNpZ24", "eyJhbGci"],
  ])("redacts %s", (input, leaked) => {
    const out = scrubSensitiveText(input);
    expect(out).not.toContain(leaked);
    expect(out).toContain(REDACTED);
  });

  test("redacts key=value secrets in free text and JSON", () => {
    expect(scrubSensitiveText("retry with api_key=supersecret123 now")).toBe(`retry with api_key=${REDACTED} now`);
    expect(scrubSensitiveText("token=abc123&x=1")).toBe(`token=${REDACTED}&x=1`);
    expect(scrubSensitiveText('{"password": "hunter2", "ok": true}')).toBe(`{"password": "${REDACTED}", "ok": true}`);
  });

  test("redacts Cookie / X-Helm-Token header values", () => {
    expect(scrubSensitiveText("Cookie: session=abc; theme=dark")).not.toContain("abc");
    expect(scrubSensitiveText("x-helm-token: deadbeefcafe")).toBe(`x-helm-token: ${REDACTED}`);
  });

  test("strips URL query strings, fragments, and credentials", () => {
    expect(scrubSensitiveText("GET https://host/path?secret=1 failed")).toBe("GET https://host/path failed");
    expect(scrubSensitiveText("see http://127.0.0.1:4242/api/x#frag")).toBe("see http://127.0.0.1:4242/api/x");
    expect(scrubSensitiveText("wss://user:pass@example.com/ws?t=1")).toBe("wss://example.com/ws");
    expect(scrubSensitiveText("app:///dist/assets/index.js")).toBe("app:///dist/assets/index.js");
  });

  test("replaces home-directory usernames in POSIX and Windows paths", () => {
    expect(scrubSensitiveText("at /Users/alice/code/helm/x.ts:1:2")).toBe("at /Users/<user>/code/helm/x.ts:1:2");
    expect(scrubSensitiveText("open /home/bob/.helm/helm.db")).toBe("open /home/<user>/.helm/helm.db");
    expect(scrubSensitiveText("C:\\Users\\carol\\AppData\\Roaming\\Helm")).toBe("C:\\Users\\<user>\\AppData\\Roaming\\Helm");
    expect(scrubSensitiveText('"C:\\\\Users\\\\dave\\\\x"')).toBe('"C:\\\\Users\\\\<user>\\\\x"');
    expect(scrubSensitiveText("file:///Users/erin/a.js?x=1")).toBe("file:///Users/<user>/a.js");
  });

  test("redacts email addresses but keeps release identifiers", () => {
    expect(scrubSensitiveText("user alice@example.com failed")).toBe("user [email] failed");
    expect(scrubSensitiveText("helm@0.4.1-beta.2")).toBe("helm@0.4.1-beta.2");
  });

  test("is idempotent and leaves ordinary text alone", () => {
    const once = scrubSensitiveText("Bearer abcdefghijkl https://x.dev/a?b=c /Users/al/x");
    expect(scrubSensitiveText(once)).toBe(once);
    expect(scrubSensitiveText("TypeError: cannot read properties of undefined (reading 'id')")).toBe("TypeError: cannot read properties of undefined (reading 'id')");
  });
});

describe("isSensitiveKey", () => {
  test.each(["transcript", "prompt", "clipboard", "password", "secret", "token", "apiKey", "api_key", "Authorization", "cookie", "body", "requestBody", "audio", "X-Helm-Token", "ownerToken", "ip_address"])("%s is sensitive", (key) => {
    expect(isSensitiveKey(key)).toBe(true);
  });
  test.each(["message", "url", "status", "level", "category", "method", "id", "name"])("%s is not", (key) => {
    expect(isSensitiveKey(key)).toBe(false);
  });
});

describe("scrubSentryEvent", () => {
  const event = {
    event_id: "0123456789abcdef0123456789abcdef",
    release: "helm@0.4.1",
    environment: "production",
    server_name: "alices-macbook.local",
    message: "failed GET https://api.example.com/v1?key=abc",
    user: { id: "anon-1", ip_address: "203.0.113.7", email: "alice@example.com", username: "alice" },
    request: { url: "https://app.example.com/page?q=secret#x", cookies: { sid: "1" }, data: { page: "payload" }, query_string: "q=secret", headers: { Authorization: "Bearer zzzzzzzzzz", Accept: "*/*" } },
    exception: {
      values: [{
        type: "Error",
        value: "boom at /Users/alice/x.ts with sk-ant-api03-AAAAbbbbCCCCdddd1234",
        stacktrace: { frames: [{ filename: "/home/alice/app/main.js", abs_path: "C:\\Users\\alice\\app\\main.js", function: "f", lineno: 3, vars: { token: "t", local: "secret value" } }] },
      }],
    },
    breadcrumbs: { values: [{ category: "fetch", message: "POST http://127.0.0.1:4242/rpc?token=abc", data: { url: "https://x.dev/a?b=1", body: "{...}", transcript: "hello world" } }] },
    extra: { prompt: "write me a poem", nested: { clipboard: "copied", fine: "ok", deeper: { apiKey: "k" } } },
    contexts: { app: { name: "Helm" }, device: { name: "Alice's MacBook", arch: "arm64" }, page: { audio: [1, 2, 3] } },
    tags: { token: "abc", route: "/settings" },
    sdk: { name: "sentry.javascript.electron", version: "8.5.0" },
  };
  const out = scrubSentryEvent(event) as typeof event & Record<string, unknown>;
  const json = JSON.stringify(out);

  test("drops PII fields", () => {
    expect(out.server_name).toBeUndefined();
    expect(out.user as unknown).toEqual({ id: "anon-1" });
    expect(out.request).not.toHaveProperty("cookies");
    expect(out.request).not.toHaveProperty("data");
    expect(out.request).not.toHaveProperty("query_string");
    expect((out.contexts.device as Record<string, unknown>).name).toBeUndefined();
    expect((out.sdk as unknown as { settings: { infer_ip: string } }).settings.infer_ip).toBe("never");
  });

  test("redacts sensitive keys recursively in extra / contexts / tags / breadcrumbs.data / headers", () => {
    expect(out.extra.prompt).toBe(REDACTED);
    expect(out.extra.nested.clipboard).toBe(REDACTED);
    expect(out.extra.nested.fine).toBe("ok");
    expect(out.extra.nested.deeper.apiKey).toBe(REDACTED);
    expect(out.tags.token).toBe(REDACTED);
    expect(out.tags.route).toBe("/settings");
    expect(out.contexts.page.audio as unknown).toBe(REDACTED);
    expect(out.breadcrumbs.values[0]!.data.transcript).toBe(REDACTED);
    expect(out.breadcrumbs.values[0]!.data.body).toBe(REDACTED);
    expect(out.request.headers.Authorization).toBe(REDACTED);
    expect(out.request.headers.Accept).toBe("*/*");
  });

  test("scrubs URLs, paths, and secrets in every string; drops frame vars", () => {
    expect(out.message).toBe("failed GET https://api.example.com/v1");
    expect(out.request.url).toBe("https://app.example.com/page");
    expect(out.breadcrumbs.values[0]!.message).toBe("POST http://127.0.0.1:4242/rpc");
    expect(out.breadcrumbs.values[0]!.data.url).toBe("https://x.dev/a");
    const frame = out.exception.values[0]!.stacktrace.frames[0]! as Record<string, unknown>;
    expect(frame.vars).toBeUndefined();
    expect(frame.filename).toBe("/home/<user>/app/main.js");
    expect(frame.abs_path).toBe("C:\\Users\\<user>\\app\\main.js");
    expect(out.exception.values[0]!.value).toBe(`boom at /Users/<user>/x.ts with ${REDACTED}`);
    for (const leak of ["alice@example.com", "203.0.113.7", "hello world", "write me a poem", "sk-ant", "Alice's MacBook", "key=abc", "token=abc"]) expect(json).not.toContain(leak);
  });

  test("keeps identifiers verbatim and does not mutate the input", () => {
    expect(out.event_id).toBe(event.event_id);
    expect(out.release).toBe("helm@0.4.1");
    expect(out.environment).toBe("production");
    expect(event.user.ip_address).toBe("203.0.113.7");
    expect(event.exception.values[0]!.stacktrace.frames[0]!.vars.token).toBe("t");
  });

  test("survives cycles", () => {
    const cyclic: Record<string, unknown> = { message: "x" };
    cyclic.extra = { self: cyclic };
    expect(() => scrubSentryEvent(cyclic)).not.toThrow();
  });
});

describe("createEventRateLimiter", () => {
  test("allows at most maxPerFingerprint repeats of one error", () => {
    const limiter = createEventRateLimiter({ maxPerFingerprint: 3, maxPerSession: 30 });
    const results = Array.from({ length: 10 }, (_, i) => limiter.shouldSend(errorEvent("TypeError", `x is undefined at row ${i}`)));
    expect(results).toEqual([true, true, true, false, false, false, false, false, false, false]);
    expect(limiter.sentCount).toBe(3);
    expect(limiter.droppedCount).toBe(7);
  });

  test("caps the whole session at maxPerSession", () => {
    const limiter = createEventRateLimiter({ maxPerFingerprint: 3, maxPerSession: 30 });
    let sent = 0;
    for (let i = 0; i < 100; i += 1) if (limiter.shouldSend(errorEvent("Error", "boom", { filename: "a.js", function: `fn${i}`, lineno: i }))) sent += 1;
    expect(sent).toBe(30);
    limiter.reset();
    expect(limiter.shouldSend(errorEvent("Error", "boom"))).toBe(true);
  });

  test("different top frames are different fingerprints", () => {
    const a = sentryEventFingerprint(errorEvent("Error", "boom", { filename: "a.js", function: "x", lineno: 1 }));
    const b = sentryEventFingerprint(errorEvent("Error", "boom", { filename: "b.js", function: "x", lineno: 1 }));
    expect(a).not.toBe(b);
    expect(sentryEventFingerprint(errorEvent("Error", "id 01HZX3K4M5N6P7Q8R9S0T1V2W3 missing"))).toBe(sentryEventFingerprint(errorEvent("Error", "id 01HZX3K4M5N6P7Q8R9S0T1V2W4 missing")));
  });

  test.each([
    ["AbortError", "The operation was aborted."],
    ["DOMException", "AbortError: signal is aborted without reason"],
    ["TypeError", "fetch failed: connect ECONNREFUSED 127.0.0.1:4242"],
    ["Error", "net::ERR_INTERNET_DISCONNECTED"],
    ["Error", "net::ERR_NETWORK_CHANGED"],
    ["Error", "ResizeObserver loop completed with undelivered notifications."],
  ])("drops noisy %s: %s", (type, value) => {
    const limiter = createEventRateLimiter();
    expect(isNoisyErrorEvent(errorEvent(type, value))).toBe(true);
    expect(limiter.shouldSend(errorEvent(type, value))).toBe(false);
  });

  test("keeps ECONNREFUSED to non-loopback hosts and honours custom ignores", () => {
    expect(isNoisyErrorEvent(errorEvent("Error", "connect ECONNREFUSED 10.0.0.5:443"))).toBe(false);
    const limiter = createEventRateLimiter({ ignore: [/flaky widget/] });
    expect(limiter.shouldSend(errorEvent("Error", "flaky widget exploded"))).toBe(false);
    expect(createEventRateLimiter({ keepNoisy: true }).shouldSend(errorEvent("AbortError", "aborted"))).toBe(true);
  });

  test("normalizes volatile message parts", () => {
    expect(normalizeErrorMessage("row 42 of 'alice' failed (id 3f2a9c1d77)")).toBe("row <n> of '…' failed (id <id>)");
  });
});

describe("env helpers", () => {
  test("HELM_TELEMETRY=0 / DO_NOT_TRACK disable telemetry", () => {
    expect(telemetryDisabledByEnv({ HELM_TELEMETRY: "0" })).toBe(true);
    expect(telemetryDisabledByEnv({ HELM_TELEMETRY: "off" })).toBe(true);
    expect(telemetryDisabledByEnv({ DO_NOT_TRACK: "1" })).toBe(true);
    expect(telemetryDisabledByEnv({ HELM_TELEMETRY: "1" })).toBe(false);
    expect(telemetryDisabledByEnv({})).toBe(false);
  });

  test("resolveSentryDsn prefers HELM_SENTRY_DSN, then SENTRY_DSN, and respects opt-out", () => {
    expect(resolveSentryDsn({ HELM_SENTRY_DSN: "https://a@x/1", SENTRY_DSN: "https://b@x/2" })).toBe("https://a@x/1");
    expect(resolveSentryDsn({ SENTRY_DSN: " https://b@x/2 " })).toBe("https://b@x/2");
    expect(resolveSentryDsn({ HELM_SENTRY_DSN: "https://a@x/1", HELM_TELEMETRY: "0" })).toBeUndefined();
    expect(resolveSentryDsn({}, "https://c@x/3")).toBe("https://c@x/3");
    expect(resolveSentryDsn({ HELM_SENTRY_DSN: "  " })).toBeUndefined();
  });
});
