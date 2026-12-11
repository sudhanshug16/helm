import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { REDACTED, createEventRateLimiter } from "@helm/protocol";
import { IPC } from "../../electron/channels";
import { TELEMETRY_FILE, TelemetryController, readTelemetryPref, registerTelemetryIpc, writeTelemetryPref } from "../../electron/telemetry";
import { ErrorBoundary, ErrorRecoveryScreen, errorSummary } from "../components/ErrorBoundary";
import type { DesktopTelemetryStatus } from "../lib/desktop-bridge";
import { rendererSentryOptions } from "../lib/sentry";
import { CrashReportingSettings, telemetryBadge } from "../views/SettingsGeneral";

const DSN = "https://pub@o1.ingest.sentry.io/7";
const dirs: string[] = [];
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), "helm-telemetry-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const controller = (dir: string, dsn: string | undefined = DSN, onActivate?: () => void) =>
  new TelemetryController({ userDataDir: dir, dsn, release: "helm@1.2.3", environment: "production", ...(onActivate ? { onActivate } : {}) });

describe("telemetry preference (userData/telemetry.json)", () => {
  test("defaults to on, persists off, and survives a restart", () => {
    const dir = tempDir();
    expect(readTelemetryPref(dir)).toBeUndefined();
    const first = controller(dir);
    expect(first.status()).toEqual({ configured: true, enabled: true, active: true, environment: "production", release: "helm@1.2.3" });
    expect(first.setEnabled(false)).toMatchObject({ enabled: false, active: false });
    expect(JSON.parse(readFileSync(join(dir, TELEMETRY_FILE), "utf8")).enabled).toBe(false);
    const restarted = controller(dir);
    expect(restarted.enabled).toBe(false);
    expect(restarted.active).toBe(false);
  });

  test("is never active without a DSN, even when enabled", () => {
    const dir = tempDir();
    const ctrl = controller(dir, "");
    expect(ctrl.status()).toMatchObject({ configured: false, enabled: true, active: false });
  });

  test("ignores a corrupt preference file", () => {
    const dir = tempDir();
    writeFileSync(join(dir, TELEMETRY_FILE), "{not json");
    expect(readTelemetryPref(dir)).toBeUndefined();
    writeTelemetryPref(dir, true);
    expect(readTelemetryPref(dir)).toBe(true);
    expect(existsSync(join(dir, `${TELEMETRY_FILE}.${process.pid}.tmp`))).toBe(false);
  });

  test("re-enabling mid-session lazily activates the SDK once", () => {
    const dir = tempDir();
    writeTelemetryPref(dir, false);
    let activations = 0;
    const ctrl = controller(dir, DSN, () => { activations += 1; });
    ctrl.setEnabled(true);
    ctrl.setEnabled(true);
    expect(activations).toBe(1);
  });

  test("sidecar env forwards the DSN only while active, else forces HELM_TELEMETRY=0", () => {
    const dir = tempDir();
    const ctrl = controller(dir);
    expect(ctrl.sidecarEnv()).toEqual({ HELM_SENTRY_DSN: DSN, HELM_TELEMETRY: "1" });
    ctrl.setEnabled(false);
    expect(ctrl.sidecarEnv()).toEqual({ HELM_TELEMETRY: "0" });
    expect(controller(tempDir(), "").sidecarEnv()).toEqual({ HELM_TELEMETRY: "0" });
  });

  test("IPC: helm:telemetry:get / helm:telemetry:set (boolean only)", async () => {
    expect(IPC.telemetryGet).toBe("helm:telemetry:get");
    expect(IPC.telemetrySet).toBe("helm:telemetry:set");
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const dir = tempDir();
    registerTelemetryIpc((channel, fn) => { handlers.set(channel, fn); }, controller(dir));
    expect(await handlers.get(IPC.telemetryGet)!()).toMatchObject({ enabled: true, active: true });
    expect(await handlers.get(IPC.telemetrySet)!(false)).toMatchObject({ enabled: false, active: false });
    expect(() => handlers.get(IPC.telemetrySet)!("no")).toThrow("Invalid telemetry preference.");
    expect(readTelemetryPref(dir)).toBe(false);
  });

  test("preload exposes the bridge and Sentry's IPC hookup; main wires them up first", () => {
    const root = join(import.meta.dir, "../..");
    const preload = readFileSync(join(root, "electron/preload.ts"), "utf8");
    expect(preload).toContain('import "@sentry/electron/preload";');
    expect(preload).toContain("get: () => invoke(IPC.telemetryGet)");
    expect(preload).toContain("set: (enabled) => invoke(IPC.telemetrySet, enabled)");
    const main = readFileSync(join(root, "electron/main.ts"), "utf8");
    expect(main.indexOf("initMainSentry()")).toBeGreaterThan(-1);
    expect(main.indexOf("initMainSentry()")).toBeLessThan(main.indexOf("app.whenReady()"));
    expect(main).toContain("registerTelemetryIpc(handle, telemetry)");
    expect(main).toContain("env: () => telemetry.sidecarEnv()");
  });
});

describe("renderer Sentry options", () => {
  const event = () => ({
    message: "GET http://127.0.0.1:4242/api/rpc?token=abc failed",
    extra: { transcript: "hi" },
    exception: { values: [{ type: "TypeError", value: "x is undefined", stacktrace: { frames: [{ filename: "app:///dist/assets/index.js", function: "f", lineno: 1 }] } }] },
  });

  test("never records Session Replay and samples traces at 10%", () => {
    const options = rendererSentryOptions({ release: "helm@1", environment: "production", isEnabled: () => true });
    expect(options.replaysSessionSampleRate).toBe(0);
    expect(options.replaysOnErrorSampleRate).toBe(0);
    expect(options.tracesSampleRate).toBe(0.1);
    expect(options.traceLifecycle).toBe("static");
    expect(options.tracePropagationTargets).toEqual([]);
    expect(options.dataCollection.userInfo).toBe(false);
  });

  test("beforeSend scrubs, rate-limits, and respects the live flag", () => {
    let enabled = true;
    const options = rendererSentryOptions({ release: "r", environment: "e", isEnabled: () => enabled, limiter: createEventRateLimiter({ maxPerFingerprint: 2 }) });
    const first = options.beforeSend(event()) as ReturnType<typeof event>;
    expect(first.message).toBe("GET http://127.0.0.1:4242/api/rpc failed");
    expect(first.extra.transcript).toBe(REDACTED);
    expect(options.beforeSend(event())).not.toBeNull();
    expect(options.beforeSend(event())).toBeNull();
    enabled = false;
    expect(options.beforeSend({ ...event(), message: "other" })).toBeNull();
    expect(options.beforeSendTransaction({ transaction: "/" })).toBeNull();
  });

  test("drops console and UI breadcrumbs", () => {
    const options = rendererSentryOptions({ release: "r", environment: "e", isEnabled: () => true });
    expect(options.beforeBreadcrumb({ category: "console" })).toBeNull();
    expect(options.beforeBreadcrumb({ category: "ui.click" })).toBeNull();
    expect(options.beforeBreadcrumb({ category: "fetch" })).toEqual({ category: "fetch" });
  });
});

describe("main bundle build", () => {
  test("bakes HELM_SENTRY_DSN / HELM_BACKEND_SENTRY_DSN and strips Bun's debug id so sentry-cli can inject one", async () => {
    const { mainBuildDefines, stripBunDebugId } = await import("../../scripts/build-electron-main");
    expect(mainBuildDefines({})).toEqual({ __HELM_SENTRY_DSN__: '""', __HELM_BACKEND_SENTRY_DSN__: '""' });
    expect(mainBuildDefines({
      HELM_SENTRY_DSN: " https://k@o1.ingest.sentry.io/2 ",
      HELM_BACKEND_SENTRY_DSN: " https://b@o1.ingest.sentry.io/3 ",
    })).toEqual({
      __HELM_SENTRY_DSN__: '"https://k@o1.ingest.sentry.io/2"',
      __HELM_BACKEND_SENTRY_DSN__: '"https://b@o1.ingest.sentry.io/3"',
    });
    expect(stripBunDebugId("code();\n\n//# debugId=6E0A7EC6B68C26FE64756E2164756E21\n")).toBe("code();\n\n");
    expect(stripBunDebugId("code();\n")).toBe("code();\n");
  });
});

describe("ErrorBoundary", () => {
  test("renders children when nothing failed", () => {
    expect(renderToStaticMarkup(<ErrorBoundary><p>ok</p></ErrorBoundary>)).toBe("<p>ok</p>");
  });

  test("captures the crash and renders the calm recovery screen instead of a white screen", () => {
    const captured: Array<{ error: unknown; stack?: string }> = [];
    let reloads = 0;
    const boundary = new ErrorBoundary({ children: <p>ok</p>, onError: (error, stack) => captured.push({ error, ...(stack ? { stack } : {}) }), onReload: () => { reloads += 1; } });
    const error = new TypeError("Cannot read properties of undefined (reading 'tabs')");
    boundary.state = { ...boundary.state, ...ErrorBoundary.getDerivedStateFromError(error) };
    boundary.componentDidCatch(error, { componentStack: "\n    at AppShell" });
    expect(captured).toEqual([{ error, stack: "\n    at AppShell" }]);
    const html = renderToStaticMarkup(boundary.render() as React.ReactElement);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Helm hit an unexpected error");
    expect(html).toContain("Reload Helm");
    expect(html).toContain("TypeError: Cannot read properties of undefined (reading &#x27;tabs&#x27;)");
    const screen = ErrorRecoveryScreen({ error, onReload: () => { reloads += 1; } });
    const button = (screen.props.children.props.children as React.ReactElement[]).find((child) => child?.type === "button") as React.ReactElement<{ onClick: () => void }>;
    button.props.onClick();
    expect(reloads).toBe(1);
  });

  test("errorSummary keeps one short line", () => {
    expect(errorSummary(new Error("a\nb"))).toBe("Error: a");
    expect(errorSummary("x".repeat(500))).toHaveLength(240);
  });
});

describe("Settings → Crash & error reporting", () => {
  const status = (patch: Partial<DesktopTelemetryStatus>): DesktopTelemetryStatus =>
    ({ configured: true, enabled: true, active: true, environment: "production", release: "helm@1", ...patch });

  test("badge reflects Active / Off / local dev build", () => {
    expect(telemetryBadge(status({}))).toEqual({ label: "Active", tone: "ok" });
    expect(telemetryBadge(status({ enabled: false, active: false }))).toEqual({ label: "Off", tone: "quiet" });
    expect(telemetryBadge(status({ configured: false, active: false }))).toEqual({ label: "Disabled in local dev build (no DSN)", tone: "quiet" });
  });

  test("renders the toggle with the privacy explanation", () => {
    const html = renderToStaticMarkup(<CrashReportingSettings initialStatus={status({ enabled: false, active: false })} />);
    expect(html).toContain("Crash &amp; error reporting");
    expect(html).toContain("Sends anonymized crash dumps and error traces (tokens, transcripts, prompts, and URL queries are stripped)");
    expect(html).toContain('name="crash-reporting"');
    expect(html).not.toMatch(/<input[^>]*checked=""/);
    expect(html).toContain(">Off<");
    const dev = renderToStaticMarkup(<CrashReportingSettings initialStatus={status({ configured: false, active: false })} />);
    expect(dev).toContain("Disabled in local dev build (no DSN)");
  });
});
