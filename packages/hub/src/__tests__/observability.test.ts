import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REDACTED, type SentryFetch } from "@helm/protocol";
import { createHubReporter } from "../observability";
import { createHubServer } from "../server";

const DSN = "https://pub@o1.ingest.sentry.io/99";

function recordingFetch() {
  const bodies: Array<Record<string, any>> = [];
  const fetch: SentryFetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body.split("\n")[2]!));
    return { status: 200 };
  };
  return { bodies, fetch };
}

describe("helm-hub crash reporting", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  test("is a no-op without a DSN", async () => {
    const { bodies, fetch } = recordingFetch();
    const reporter = createHubReporter({ env: {}, fetch });
    expect(reporter.active).toBe(false);
    reporter.captureException(new Error("x"));
    await reporter.flush();
    expect(bodies).toHaveLength(0);
  });

  test("HTTP 500 route errors are reported, scrubbed, and still answer 500", async () => {
    const { bodies, fetch } = recordingFetch();
    const reporter = createHubReporter({ env: { HELM_SENTRY_DSN: DSN }, fetch });
    const dir = mkdtempSync(join(tmpdir(), "hub-obs-"));
    dirs.push(dir);
    const hub = createHubServer({
      dataDir: dir, dbPath: ":memory:", publicUrl: "https://hub.test", env: {}, log: () => {},
      reportError: (error, context) => { reporter.captureException(error, { tags: { kind: "http_5xx", method: context.method }, extra: { path: context.path, body: "secret payload" } }); },
    });
    hub.app.get("/__boom", () => { throw new Error("upstream said Bearer sk-ant-api03-AAAAbbbbCCCCdddd1234 is invalid"); });
    const res = await hub.fetch(new Request("https://hub.test/__boom?apiKey=abc"));
    expect(res.status).toBe(500);
    await reporter.flush();
    expect(bodies).toHaveLength(1);
    const event = bodies[0]!;
    expect(event.release).toMatch(/^helm-hub@/);
    expect(event.tags).toMatchObject({ service: "helm-hub", kind: "http_5xx", method: "GET" });
    expect(event.extra).toEqual({ path: "/__boom", body: REDACTED });
    expect(JSON.stringify(event)).not.toContain("sk-ant");
    expect(JSON.stringify(event)).not.toContain("apiKey=abc");
    await hub.close();
  });
});
