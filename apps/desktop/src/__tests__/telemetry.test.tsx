import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { REDACTED, createEventRateLimiter } from "@helm/protocol";
import { ErrorBoundary, ErrorRecoveryScreen, errorSummary } from "../components/ErrorBoundary";
import type { DesktopTelemetryStatus } from "../lib/helm-app";
import { rendererSentryOptions } from "../lib/sentry";
import { CrashReportingSettings, telemetryBadge } from "../views/SettingsGeneral";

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
