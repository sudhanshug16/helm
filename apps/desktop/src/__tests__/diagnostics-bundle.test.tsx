import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { DIAG_LOG_CAP_NOTE, type DiagLogEntry, type PodDiagnosticsBundle } from "@helm/protocol";
import { IssueReportModal } from "../components/IssueReportModal";
import { DiagnosticsSection, diagnosticsIssueContext } from "../components/DiagnosticsSection";
import type { DesktopDiagnosticsBundle, HelmDesktopBridge } from "../lib/desktop-bridge";
import { buildDiagnosticsReport, collectDiagnosticsBundle, formatDiagnosticsBundle, type DiagnosticsBundleParts } from "../lib/diagnostics-bundle";
import { useDeveloperMode } from "../lib/dev-mode";
import type { CallSystemFn } from "../lib/helm-client";
import { attachmentCandidates, buildIssueInput } from "../lib/automations";
import { installRendererDiagnostics, noteDiagnostic, rendererDiagnosticEntries, resetRendererDiagnostics } from "../lib/renderer-diagnostics";
import { GeneralSettings } from "../views/SettingsGeneral";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { buildDesktopDiagnostics, diag, diagTail, initDiagnostics, resetDiagnosticsForTests, urlSummary } from "../../electron/diagnostics";
import { stderrErrorLines } from "../../electron/sidecar";
import { restoreServerState } from "./helpers/store";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
const dirs: string[] = [];
afterEach(() => {
  restoreServerState(serverState, initial);
  useHelmStore.setState(initial, true);
  resetRendererDiagnostics();
  resetDiagnosticsForTests();
  useDeveloperMode.getState().resetForTests();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const noop = () => {};

const entry = (area: DiagLogEntry["area"], msg: string, level: DiagLogEntry["level"] = "info", data?: Record<string, unknown>): DiagLogEntry =>
  ({ ts: "2026-12-12T10:00:00.000Z", level, area, msg, ...(data ? { data } : {}) });

const desktopBundle: DesktopDiagnosticsBundle = {
  generatedAt: "2026-12-12T10:00:01.000Z",
  appVersion: "1.2.3",
  electronVersion: "45.6.2",
  chromeVersion: "140.0.0.0",
  platform: "darwin",
  arch: "arm64",
  osRelease: "25.1.0",
  osPermissions: { platform: "darwin", microphone: "granted", camera: "denied", screen: "not-determined", accessibility: false, notifications: "granted", checkedAt: "2026-12-12T10:00:00.000Z" },
  logDir: "/Users/<user>/Library/Application Support/Helm/logs",
  mainEntries: [entry("focus", "focus restore suppressed (post-activation settle)", "warn"), entry("permissions", "web permission decision", "warn", { host: "meet.example.com", capability: "camera", outcome: "blocked_by_os" })],
};

const podBundle: PodDiagnosticsBundle = {
  podId: "pod_01JTEST" as PodDiagnosticsBundle["podId"],
  version: "0.9.0",
  uptimeMs: 3_600_000,
  platform: "darwin",
  arch: "arm64",
  runtime: "bun 1.4.3",
  logDir: "/Users/<user>/.helm/logs",
  entries: [entry("harness", "codex app-server exited", "error", { code: 1, durationMs: 42 })],
};

describe("formatDiagnosticsBundle", () => {
  test("combines desktop, renderer and pod entries into one readable, redacted report", () => {
    const parts: DiagnosticsBundleParts = {
      generatedAt: "2026-12-12T10:00:02.000Z",
      client: { desktop: true, origin: "http://127.0.0.1:4242", userAgent: "HelmDesktop/1.2.3" },
      desktop: desktopBundle,
      renderer: [entry("renderer", "uncaught error", "error", { message: "boom at https://app.example.com/x?session=abc", clipboard: "copied secret" })],
      pod: podBundle,
    };
    const text = formatDiagnosticsBundle(parts);
    expect(text).toContain("# Helm diagnostics");
    expect(text).toContain("summary: 4 entries · 2 errors · 2 warnings");
    expect(text).toContain(DIAG_LOG_CAP_NOTE);
    expect(text).toContain("app: 1.2.3");
    expect(text).toContain("electron: 45.6.2");
    expect(text).toContain("os: darwin arm64 (25.1.0)");
    expect(text).toContain("os permissions: microphone=granted camera=denied screen=not-determined accessibility=false notifications=granted");
    expect(text).toContain("pod: pod_01JTEST");
    expect(text).toContain("runtime: bun 1.4.3");
    expect(text).toContain("uptime: 60m");
    expect(text).toContain("## Desktop main log (2)");
    expect(text).toContain("## Renderer (1)");
    expect(text).toContain("## Pod log (1)");
    expect(text).toContain("WARN  focus       focus restore suppressed (post-activation settle)");
    expect(text).toContain('ERROR harness     codex app-server exited {"code":1,"durationMs":42}');
    // Redacted again on export, even if a part slipped through unredacted.
    expect(text).toContain("https://app.example.com/x?[redacted]");
    expect(text).not.toContain("session=abc");
    expect(text).not.toContain("copied secret");
    // Sections appear in a stable order.
    const order = ["## Helm Desktop", "## Pod (helmd)", "## Desktop main log", "## Renderer", "## Pod log"].map((h) => text.indexOf(h));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test("degrades gracefully when the pod is offline and outside Helm Desktop", () => {
    const offline = formatDiagnosticsBundle({ generatedAt: "2026-12-12T10:00:00.000Z", client: { desktop: true }, desktop: desktopBundle, renderer: [], pod: null, podError: "No Helm pod is answering at http://127.0.0.1:4242." });
    expect(offline).toContain("(pod diagnostics unavailable: No Helm pod is answering at http://127.0.0.1:4242.)");
    expect(offline).toContain("## Pod log (0)\n(unavailable)");
    expect(offline).toContain("(no renderer errors or notes)");
    expect(offline).toContain("## Desktop main log (2)");

    const web = formatDiagnosticsBundle({ generatedAt: "2026-12-12T10:00:00.000Z", client: { desktop: false }, renderer: [entry("renderer", "note")], pod: podBundle });
    expect(web).toContain("(not running in Helm Desktop)");
    expect(web).toContain("## Desktop main log (0)\n(unavailable)");
    expect(web).toContain("## Pod log (1)");
  });
});

describe("collectDiagnosticsBundle", () => {
  const bridge = (bundle: () => Promise<DesktopDiagnosticsBundle>) => ({ platform: "darwin", diagnostics: { bundle, openLogs: async () => ({ ok: true }) } }) as unknown as HelmDesktopBridge;

  test("gathers desktop + renderer + pod parts", async () => {
    const calls: string[] = [];
    const callSystem = (async (method: string, params: unknown) => { calls.push(`${method}:${JSON.stringify(params)}`); return podBundle; }) as unknown as CallSystemFn;
    noteDiagnostic("clips", "camera bubble failed", { error: "denied" }, "warn");
    const parts = await collectDiagnosticsBundle({ bridge: bridge(async () => desktopBundle), callSystem, podConnected: true, origin: "http://127.0.0.1:4242", now: () => new Date("2026-12-12T00:00:00Z") });
    expect(calls).toEqual(['system.diagnostics_bundle:{"limit":200}']);
    expect(parts.generatedAt).toBe("2026-12-12T00:00:00.000Z");
    expect(parts.desktop).toEqual(desktopBundle);
    expect(parts.pod).toEqual(podBundle);
    expect(parts.renderer.map((e) => e.msg)).toEqual(["camera bubble failed"]);
    expect(parts.client).toEqual({ desktop: true, origin: "http://127.0.0.1:4242" });
  });

  test("an offline / older pod or a failing bridge never blocks the bundle", async () => {
    const failing = (async () => { throw new Error("method_not_found: system.diagnostics_bundle"); }) as unknown as CallSystemFn;
    const older = await buildDiagnosticsReport({ bridge: bridge(async () => { throw new Error("IPC down"); }), callSystem: failing, podConnected: true });
    expect(older.parts.pod).toBeNull();
    expect(older.parts.podError).toBe("method_not_found: system.diagnostics_bundle");
    expect(older.parts.desktop).toBeNull();
    expect(older.text).toContain("(desktop diagnostics unavailable: IPC down)");

    let called = false;
    const offline = await collectDiagnosticsBundle({ callSystem: (async () => { called = true; return podBundle; }) as unknown as CallSystemFn, podConnected: false });
    expect(called).toBe(false);
    expect(offline.podError).toBe("No pod connected.");

    const hung = await collectDiagnosticsBundle({ callSystem: ((() => new Promise(() => {})) as unknown) as CallSystemFn, podConnected: true, timeoutMs: 20 });
    expect(hung.podError).toBe("timed out after 0s");
  });
});

describe("renderer diagnostics ring", () => {
  test("captures window errors and unhandled rejections, redacted, bounded to 100", () => {
    const target = new EventTarget();
    const detach = installRendererDiagnostics(target);
    expect(installRendererDiagnostics(target)).toBe(detach); // idempotent
    const error = Object.assign(new Event("error"), { error: new Error("Cannot read x of undefined at /Users/alice/app.js"), filename: "file:///Applications/Helm.app/dist/assets/index-abc.js", lineno: 10, colno: 4 });
    target.dispatchEvent(error);
    target.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: "fetch https://pod/rpc?token=zzz failed" }));
    const [first, second] = rendererDiagnosticEntries();
    expect(first).toMatchObject({ level: "error", area: "renderer", msg: "uncaught error", data: { name: "Error", message: "Cannot read x of undefined at /Users/<user>/app.js", source: "index-abc.js", line: 10, column: 4 } });
    expect(second).toMatchObject({ level: "error", area: "renderer", msg: "unhandled promise rejection", data: { value: "fetch https://pod/rpc?[redacted] failed" } });

    detach();
    target.dispatchEvent(Object.assign(new Event("error"), { error: new Error("after detach") }));
    expect(rendererDiagnosticEntries()).toHaveLength(2);

    for (let i = 0; i < 150; i++) noteDiagnostic("focus", `note ${i}`, { transcript: "never" });
    const entries = rendererDiagnosticEntries();
    expect(entries).toHaveLength(100);
    expect(entries.at(-1)).toMatchObject({ msg: "note 149", data: { transcript: "[redacted 5 chars]" } });
    expect(installRendererDiagnostics(undefined)()).toBeUndefined();
  });
});

describe("electron main diagnostics", () => {
  test("memory before init, flushed to <userData>/logs/main.jsonl, redacted bundle", () => {
    diag.info("app", "early entry before userData is known");
    const userData = mkdtempSync(join(tmpdir(), "helm-userdata-"));
    dirs.push(userData);
    const dir = initDiagnostics(userData);
    expect(dir).toBe(join(userData, "logs"));
    diag.warn("browser", "link routed", { url: urlSummary("https://mail.example.com/inbox?auth=123#x"), decision: "browser-tab" });
    diag.info("dictation", "recording stopped", { durationMs: 2100, audioBytes: 33_000, transcript: "dear diary", clipboard: "secret" });
    const raw = readFileSync(join(dir, "main.jsonl"), "utf8");
    expect(raw).toContain("early entry before userData is known");
    expect(raw).toContain('"url":"https://mail.example.com"');
    expect(raw).not.toMatch(/auth=123|dear diary|"secret"/);
    expect(existsSync(join(dir, "main.prev.jsonl"))).toBe(false);

    const bundle = buildDesktopDiagnostics({ appVersion: "1.0.0", electronVersion: "45.0.0", platform: "linux", arch: "x64", osPermissions: null });
    expect(bundle.mainEntries.map((e) => e.msg)).toEqual(["early entry before userData is known", "link routed", "recording stopped"]);
    expect(bundle).toMatchObject({ appVersion: "1.0.0", electronVersion: "45.0.0", platform: "linux", arch: "x64", osPermissions: null });
    expect(diagTail(1)[0]?.data).toEqual({ durationMs: 2100, audioBytes: 33_000, transcript: "[redacted 10 chars]", clipboard: "[redacted 6 chars]" });
    expect(urlSummary("not a url")).toBe("(invalid url)");
  });

  test("sidecar stderr filter keeps only error-looking lines", () => {
    const tail = ['{"lvl":"info","msg":"ok"}', '{"lvl":"error","msg":"bind failed"}', "listen EADDRINUSE 127.0.0.1:4242", "plain line"].join("\n");
    expect(stderrErrorLines(tail)).toEqual(['{"lvl":"error","msg":"bind failed"}', "listen EADDRINUSE 127.0.0.1:4242"]);
    expect(stderrErrorLines(undefined)).toEqual([]);
  });
});

describe("IssueReportModal diagnostics attachment", () => {
  const inputTag = (html: string, name: string) => html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))?.[0] ?? "";

  test("offers an opt-in, pre-checked, editable redacted diagnostics attachment", () => {
    const report = "# Helm diagnostics\nsummary: 1 entries · 0 errors · 0 warnings\n";
    const context = diagnosticsIssueContext(report);
    expect(context.draft).toEqual({ kind: "helm_bug", severity: "medium" });
    const html = renderToStaticMarkup(<IssueReportModal onClose={noop} context={context} />);
    expect(html).toContain("Attach redacted diagnostics");
    expect(html).toContain("helm-diagnostics.txt");
    expect(inputTag(html, "attach-diagnostics")).toContain("checked");
    expect(html).toContain("Preview &amp; edit");
    expect(html).toMatch(/<option value="helm_bug" selected/);

    const candidates = attachmentCandidates(context);
    expect(candidates.map((c) => c.key)).toEqual(["diagnostics"]);
    // The user's edits are what gets sent; unchecking sends nothing.
    const edited = buildIssueInput({ kind: "helm_bug", severity: "medium", title: "Focus jumps" }, candidates, { diagnostics: true }, { diagnostics: "edited report" });
    expect(edited.attachments).toEqual([{ name: "helm-diagnostics.txt", contentType: "text/plain", content: "edited report" }]);
    expect(buildIssueInput({ kind: "helm_bug", severity: "medium", title: "Focus jumps" }, candidates, { diagnostics: false }).attachments).toEqual([]);

    // Not offered unless a bundle was built; existing telemetry/logs candidates are unchanged.
    expect(attachmentCandidates({}).length).toBe(0);
    expect(renderToStaticMarkup(<IssueReportModal onClose={noop} context={{ draft: { kind: "helm_bug" } }} />)).not.toContain("Attach redacted diagnostics");
    const unchecked = renderToStaticMarkup(<IssueReportModal onClose={noop} context={{ draft: {}, diagnostics: report }} />);
    expect(inputTag(unchecked, "attach-diagnostics")).not.toContain("checked");
  });
});

describe("Settings → Diagnostics card", () => {
  test("renders Copy / Report / Open logs with the log-cap note", () => {
    const desktop = { platform: "darwin", diagnostics: { bundle: async () => desktopBundle, openLogs: async () => ({ ok: true }) } } as unknown as HelmDesktopBridge;
    const html = renderToStaticMarkup(<DiagnosticsSection bridge={desktop} />);
    expect(html).toContain("Diagnostics");
    expect(html).toContain("Copy diagnostics");
    expect(html).toContain("Report issue…");
    expect(html).toContain("Open logs folder");
    expect(html).toContain("Local rotating logs · capped at 10 MB · tokens, prompts &amp; transcripts redacted");

    const web = renderToStaticMarkup(<DiagnosticsSection bridge={null} />);
    expect(web).toContain("Copy diagnostics");
    expect(web).not.toContain("Open logs folder");

    expect(renderToStaticMarkup(<GeneralSettings />)).not.toContain('aria-label="Diagnostics"');
    useDeveloperMode.getState().setDeveloperMode(true);
    expect(renderToStaticMarkup(<GeneralSettings />)).toContain('aria-label="Diagnostics"');
  });
});
