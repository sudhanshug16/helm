import { afterEach, describe, expect, test } from "bun:test";
import { REDACTED, type SentryFetch } from "@helm/protocol";
import { createDaemonReporter } from "../observability";
import { OWNER_TOKEN, startDaemon, type TestDaemon } from "./helpers";

const DSN = "https://pub@o1.ingest.sentry.io/99";

function recordingFetch() {
  const bodies: Array<Record<string, any>> = [];
  const fetch: SentryFetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body.split("\n")[2]!));
    return { status: 200 };
  };
  return { bodies, fetch };
}

describe("helmd crash reporting", () => {
  test("is a no-op without a DSN", async () => {
    const { bodies, fetch } = recordingFetch();
    const reporter = createDaemonReporter({ env: {}, fetch });
    expect(reporter.active).toBe(false);
    reporter.captureException(new Error("x"));
    await reporter.flush();
    expect(bodies).toHaveLength(0);
  });

  test("HELM_TELEMETRY=0 wins over a configured DSN", () => {
    expect(createDaemonReporter({ env: { HELM_SENTRY_DSN: DSN, HELM_TELEMETRY: "0" } }).active).toBe(false);
  });

  test("sends scrubbed events tagged with the helmd release when SENTRY_DSN is set", async () => {
    const { bodies, fetch } = recordingFetch();
    const reporter = createDaemonReporter({ env: { SENTRY_DSN: DSN }, fetch });
    expect(reporter.active).toBe(true);
    reporter.captureException(new Error("POST https://slack.com/api/chat.postMessage?token=xoxb-1234567890-abcdefghij failed"), {
      extra: { transcript: "private dictation", path: "/home/alice/.helm/helm.db" },
    });
    await reporter.flush();
    expect(bodies).toHaveLength(1);
    const event = bodies[0]!;
    expect(event.release).toMatch(/^helm@\d+\.\d+\.\d+/);
    expect(event.tags.service).toBe("helmd");
    expect(event.exception.values[0].value).toBe("POST https://slack.com/api/chat.postMessage failed");
    expect(event.extra).toEqual({ transcript: REDACTED, path: "/home/<user>/.helm/helm.db" });
  });

  describe("HTTP 5xx handler errors", () => {
    let d: TestDaemon | undefined;
    afterEach(async () => { await d?.stop(); d = undefined; });

    test("unhandled route errors reach reportError and still answer 500", async () => {
      const reported: Array<{ error: unknown; context: { method: string; path: string } }> = [];
      d = await startDaemon({ reportError: (error, context) => reported.push({ error, context }) });
      d.daemon.app.get("/api/__boom", () => { throw new Error("handler exploded"); });
      const res = await fetch(`${d.url}/api/__boom`, { headers: { authorization: `Bearer ${OWNER_TOKEN}` } });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "internal error" });
      expect(reported).toHaveLength(1);
      expect((reported[0]!.error as Error).message).toBe("handler exploded");
      expect(reported[0]!.context).toEqual({ method: "GET", path: "/api/__boom" });
    });
  });
});
