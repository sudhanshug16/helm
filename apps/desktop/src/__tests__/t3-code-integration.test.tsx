import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { T3CodeConfig, T3CodeConfigPatch, type Project, type T3CodeDetection } from "@helm/protocol";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import {
  loadT3Code, mappingIssue, saveT3Code, setT3Enabled, t3DetectionSummary, t3Draft, t3FullPatch, t3SavePatch, t3StatusBadge, testT3Code,
  T3CodeIntegrationPanel, T3TestResultBanner, type T3CodeDraft, type T3CodeSnapshot,
} from "../components/T3CodeIntegrationPanel";
import { IntegrationsSettings } from "../views/SystemIntegrations";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

/** SSR renders read zustand's server snapshot (the initial state object), so patch that for render tests. */
function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

const detected: T3CodeDetection = {
  available: true, binaryPath: "/home/me/.local/bin/t3", cliVersion: "0.1.16", serviceInstalled: true, connectEnabled: true,
};
const missing: T3CodeDetection = { available: false, error: "spawn t3 ENOENT" };
const defaults = T3CodeConfig.parse({});
const project = { id: "prj_core", slug: "core", name: "Core", createdAt: "2026-12-01T00:00:00.000Z" } as unknown as Project;

/** Records every system call and answers with `reply`. */
function fakeCallSystem(reply: (method: string, input: unknown) => unknown) {
  const calls: { method: string; input: unknown }[] = [];
  const callSystem = (async (method: string, input: unknown) => {
    calls.push({ method, input });
    return reply(method, input);
  }) as unknown as HelmState["callSystem"];
  return { calls, callSystem };
}

const render = (snapshot: T3CodeSnapshot) => renderToStaticMarkup(<T3CodeIntegrationPanel initial={snapshot} />);

describe("T3 Code integration card", () => {
  test("disabled by default: compact card with Optional · Off pill, toggle and detection — no config form", () => {
    expect(defaults.enabled).toBe(false);
    const html = render({ config: defaults, detection: detected });
    expect(html).toContain("T3 Code");
    expect(html).toContain("Optional · Off");
    expect(html).toContain("Enable T3 Code delegation");
    expect(html).toContain("Leave off for a standalone Helm setup.");
    expect(html).toContain("t3 v0.1.16");
    expect(html).toContain("Service installed");
    expect(html).toContain("T3 Connect on");
    expect(html).toContain("/home/me/.local/bin/t3");
    expect(html).toContain("Rescan");
    for (const field of ["Default T3 project", "Project mappings", "Default provider", "Wait for completion by default", "Delegation guidance", "Advanced", "Test connection", "Save changes"]) {
      expect(html).not.toContain(field);
    }
  });

  test("a missing CLI stays calm while disabled", () => {
    const html = render({ config: defaults, detection: missing });
    expect(html).toContain("Optional · Off");
    expect(html).toContain("t3 CLI not detected on this pod");
    expect(html).not.toContain("ENOENT");
    expect(html).not.toContain("pill-warn");
  });

  test("status pill follows enabled + detection", () => {
    expect(t3StatusBadge(defaults, detected)).toEqual({ label: "Optional · Off", tone: "quiet" });
    expect(t3StatusBadge({ enabled: true }, detected)).toEqual({ label: "Connected", tone: "ok" });
    expect(t3StatusBadge({ enabled: true }, missing)).toEqual({ label: "CLI not found", tone: "warn" });
    expect(t3DetectionSummary({ available: true, cliVersion: "v0.2.0" })).toEqual(["t3 v0.2.0", "CLI only"]);
  });

  test("enabling saves { enabled: true } immediately and the card expands", async () => {
    const enabled = { ...defaults, enabled: true };
    const { calls, callSystem } = fakeCallSystem(() => ({ config: enabled, detection: detected }));
    const result = await setT3Enabled(callSystem, true);
    expect(calls).toEqual([{ method: "integrations.t3_code.set", input: { config: { enabled: true } } }]);

    renderState({ projects: [project] });
    const html = render(result);
    expect(html).toContain("Connected");
    expect(html).toContain("Default T3 project");
    expect(html).toContain("/path/to/repo or T3 project id");
    expect(html).toContain("Used when a task or Helm project isn’t mapped below.");
    expect(html).toContain("Add mapping");
    expect(html).toContain("Default provider");
    expect(html).toContain("Default model");
    expect(html).toContain("Default worktree base");
    expect(html).toContain("Leave blank to work in the project directory.");
    expect(html).toContain("Wait for completion by default");
    expect(html).toContain("Delegation guidance");
    expect(html).toContain("Advanced");
    expect(html).not.toContain("CLI binary path"); // advanced is closed by default
    expect(html).toContain("Test connection");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[^<]*Save changes/); // nothing dirty yet
    expect(html).not.toContain("Unsaved changes");
  });

  test("enabled without a CLI shows the warn pill and the detection error", () => {
    const html = render({ config: { ...defaults, enabled: true }, detection: missing });
    expect(html).toContain("CLI not found");
    expect(html).toContain("spawn t3 ENOENT");
  });

  test("project mappings render with a Helm project picker and a custom key input", () => {
    renderState({ projects: [project] });
    const html = render({ config: { ...defaults, enabled: true, projectMappings: { core: "/srv/core", "acme/web": "prj_t3_web" } }, detection: detected });
    expect(html).toMatch(/<option value="core" selected="">Core<\/option>/);
    expect(html).toContain('value="acme/web"');
    expect(html).toContain('value="/srv/core"');
    expect(html).toContain('value="prj_t3_web"');
    expect(html).toContain("Remove mapping 2");
  });

  test("load failures on older pods render a calm optional note", () => {
    const html = renderToStaticMarkup(<T3CodeIntegrationPanel initialError="Unknown method integrations.t3_code.get" />);
    expect(html).toContain("Optional");
    expect(html).toContain("Helm works fully without it");
    expect(html).toContain("Unknown method integrations.t3_code.get");
    expect(html).not.toContain("Enable T3 Code delegation");
  });

  test("loading requests the cached snapshot; Rescan forces a refresh", async () => {
    const { calls, callSystem } = fakeCallSystem(() => ({ config: defaults, detection: detected }));
    await loadT3Code(callSystem);
    await loadT3Code(callSystem, true);
    expect(calls.map((call) => call.input)).toEqual([{ refresh: false }, { refresh: true }]);
  });
});

describe("T3 Code save patch", () => {
  const saved: T3CodeConfig = {
    ...defaults, enabled: true, defaultProject: "/srv/old", defaultModel: "claude-opus-5-5", projectMappings: { core: "/srv/core" },
  };

  test("an untouched draft is clean", () => {
    expect(t3SavePatch(saved, t3Draft(saved))).toEqual({});
  });

  test("editing, mapping add/remove and clearing a field sends the exact minimal patch", async () => {
    let draft: T3CodeDraft = t3Draft(saved);
    draft = { ...draft, defaultProject: "  /srv/helm  " };
    draft = { ...draft, mappings: [...draft.mappings, { key: "", value: "" }] }; // Add mapping
    draft = { ...draft, mappings: draft.mappings.map((row, i) => (i === 1 ? { key: "acme/web", value: "prj_t3_web", custom: true } : row)) };
    draft = { ...draft, mappings: draft.mappings.filter((_, i) => i !== 0) }; // remove `core`
    draft = { ...draft, defaultModel: "" }; // clear an optional override
    expect(mappingIssue(draft.mappings)).toBeUndefined();

    const patch = t3SavePatch(saved, draft);
    expect(patch).toEqual({ defaultProject: "/srv/helm", defaultModel: null, projectMappings: { "acme/web": "prj_t3_web" } });
    expect(T3CodeConfigPatch.safeParse(patch).success).toBe(true);

    const next = { ...saved, defaultProject: "/srv/helm", defaultModel: undefined, projectMappings: { "acme/web": "prj_t3_web" } };
    const { calls, callSystem } = fakeCallSystem(() => ({ config: next, detection: detected }));
    const result = await saveT3Code(callSystem, patch);
    expect(calls).toEqual([{
      method: "integrations.t3_code.set",
      input: { config: { defaultProject: "/srv/helm", defaultModel: null, projectMappings: { "acme/web": "prj_t3_web" } } },
    }]);
    expect(t3SavePatch(result.config, t3Draft(result.config))).toEqual({}); // clean after save
  });

  test("wait settings are clamped and only sent when changed", () => {
    const draft = { ...t3Draft(saved), waitByDefault: true, waitTimeoutSeconds: "9000" };
    expect(t3SavePatch(saved, draft)).toEqual({ waitByDefault: true, waitTimeoutMs: 600_000 });
    expect(t3SavePatch(saved, { ...t3Draft(saved), waitTimeoutSeconds: "1" })).toEqual({ waitTimeoutMs: 5_000 });
    expect(t3SavePatch(saved, { ...t3Draft(saved), waitTimeoutSeconds: "" })).toEqual({});
  });

  test("half-filled or duplicate mappings block Save", () => {
    expect(mappingIssue([{ key: "core", value: "" }])).toContain("both sides");
    expect(mappingIssue([{ key: "core", value: "/a" }, { key: "core", value: "/b" }])).toContain("mapped twice");
    expect(mappingIssue([{ key: "", value: "" }])).toBeUndefined();
  });
});

describe("T3 Code test connection", () => {
  const draft: T3CodeDraft = { ...t3Draft({ ...defaults, enabled: true }), defaultProject: "/srv/helm", binaryPath: " " };

  test("tests the unsaved draft as a full patch (blank overrides → null)", async () => {
    const { calls, callSystem } = fakeCallSystem(() => ({ ok: true, detection: detected, sampleThreadCount: 3 }));
    const result = await testT3Code(callSystem, t3FullPatch(draft));
    expect(result).toMatchObject({ ok: true, sampleThreadCount: 3 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("integrations.t3_code.test");
    expect(calls[0]!.input).toEqual({ config: {
      enabled: true, defaultProject: "/srv/helm", binaryPath: null, baseDir: null, defaultProvider: null, defaultModel: null, defaultWorktree: null,
      delegationGuidance: null, projectMappings: {}, waitByDefault: false, waitTimeoutMs: 180_000,
    } });
    expect(T3CodeConfigPatch.safeParse((calls[0]!.input as { config: unknown }).config).success).toBe(true);
  });

  test("the result banner shows success with a sample thread count, or the failure", () => {
    const ok = renderToStaticMarkup(<T3TestResultBanner result={{ ok: true, detection: detected, sampleThreadCount: 3 }} project="/srv/helm" />);
    expect(ok).toContain("Connected");
    expect(ok).toContain("t3 v0.1.16 · 3 threads in /srv/helm");
    expect(renderToStaticMarkup(<T3TestResultBanner result={{ ok: true, detection: detected }} />)).toContain("t3 v0.1.16 · CLI reachable");

    const failed = renderToStaticMarkup(<T3TestResultBanner result={{ ok: false, detection: missing, error: "Project /srv/nope not found — run t3 project add." }} />);
    expect(failed).toContain("Failed");
    expect(failed).toContain("pill-bad");
    expect(failed).toContain("Project /srv/nope not found — run t3 project add.");
    expect(renderToStaticMarkup(<T3TestResultBanner result={{ ok: false, detection: missing }} />)).toContain("spawn t3 ENOENT");
  });

  test("the panel uses shallow store selectors and no idle animations", () => {
    const source = readFileSync(join(import.meta.dir, "..", "components/T3CodeIntegrationPanel.tsx"), "utf8");
    expect(source).toContain("useHelmStore(useShallow(");
    expect(source).not.toMatch(/useHelmStore\(\s*\)/);
    expect(source).not.toMatch(/animate-(pulse|shimmer|indeterminate)/);
  });
});

describe("Settings → Integrations", () => {
  test("renders the T3 Code panel alongside connectors and routing", () => {
    renderState({ callSystem: (async () => { throw new Error("offline"); }) as unknown as HelmState["callSystem"] });
    const html = renderToStaticMarkup(<IntegrationsSettings />);
    expect(html).toContain("Event connectors");
    expect(html).toContain("Routing rules");
    expect(html).toContain("<h2 class=\"text-sm font-semibold text-fg\">T3 Code</h2>");
    expect(html.indexOf("Routing rules")).toBeLessThan(html.indexOf(">T3 Code<"));
    expect(html.indexOf(">T3 Code<")).toBeLessThan(html.indexOf("Recent events"));
  });
});
