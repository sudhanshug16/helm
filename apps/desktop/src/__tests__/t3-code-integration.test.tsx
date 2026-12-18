import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { T3CodeConfig, T3CodeConfigPatch, T3CodeStatus, type Project } from "@helm/protocol";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import {
  adoptT3Server, connectInput, connectT3Server, emptyConnectForm, hasCustomT3Overrides, loadT3Code, mappingIssue, saveT3Code, setT3Enabled,
  t3Draft, t3NeedsAuth, t3SavePatch, t3StatusBadge, t3StatusSummary, T3CodeIntegrationPanel, type T3CodeDraft, type T3CodeSnapshot,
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

const jalebi = { id: "t3code_jalebi", name: "T3 Code", url: "http://100.75.158.99:3773/mcp", transport: "http" as const, enabled: true };
const notConfigured: T3CodeStatus = T3CodeStatus.parse({ connected: false, error: "No T3 Code MCP server is connected." });
const detectedOnly: T3CodeStatus = T3CodeStatus.parse({ connected: false, detectedServers: [jalebi], serverName: "t3code_jalebi", error: "connect ECONNREFUSED" });
const connected: T3CodeStatus = T3CodeStatus.parse({
  connected: true, serverName: "t3code_jalebi", serverUrl: "http://100.75.158.99:3773/mcp", detectedServers: [jalebi],
  projects: [
    { id: "t3p_noscrubs", title: "noscrubs", workspaceRoot: "/home/me/code/noscrubs" },
    { id: "t3p_helm", title: "helm", workspaceRoot: "/home/me/code/helm" },
  ],
  environments: [{ id: "env-mbp", name: "sudhanshu-mbp", status: "expired" }],
});
const defaults = T3CodeConfig.parse({});
const inUse = { ...defaults, enabled: true, mcpServerName: "t3code_jalebi" };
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

describe("T3 Code (MCP) integration card", () => {
  test("not configured: badge, toggle and the inline Connect T3 Code MCP server form open — no CLI fields", () => {
    const html = render({ config: defaults, status: notConfigured });
    expect(html).toContain("Not configured");
    expect(html).toContain("Enable T3 Code delegation");
    expect(html).toContain("Refresh");
    expect(html).toContain("No T3 Code MCP server connected");
    expect(html).toMatch(/aria-expanded="true"[^>]*>.*Connect T3 Code MCP server/);
    for (const field of ["Server name", "MCP URL", "Authentication", "OAuth sign-in (recommended)", "Bearer token"]) expect(html).toContain(field);
    for (const cli of ["CLI binary path", "data dir", "t3 CLI", "--base-dir", "Wait for completion", "Test connection", "binaryPath"]) expect(html).not.toContain(cli);
  });

  test("401 / OAuth-required status surfaces an inline Sign in button right on the T3 Code card", () => {
    const authStatus = T3CodeStatus.parse({
      connected: false, detectedServers: [jalebi], serverName: "t3code_jalebi",
      error: "MCP HTTP 401 (OAuth sign-in required for 't3code_jalebi') for initialize",
    });
    expect(t3NeedsAuth(authStatus)).toBe(true);
    expect(t3NeedsAuth(detectedOnly)).toBe(false);
    expect(t3NeedsAuth(connected)).toBe(false);
    const html = render({ config: inUse, status: authStatus });
    expect(html).toContain("Sign in</button>");
    expect(html).toContain("In use");
  });

  test("an already-registered T3 MCP server is offered for one-click adoption; offline shows the error", () => {
    const html = render({ config: defaults, status: detectedOnly });
    expect(html).toContain("Offline");
    expect(html).toContain("connect ECONNREFUSED");
    expect(html).toContain("t3code_jalebi");
    expect(html).toContain("Use for T3 Code");
    expect(html).toMatch(/aria-expanded="false"[^>]*>.*Connect T3 Code MCP server/);
    expect(html).not.toContain("MCP URL");
  });

  test("connected: server in use, discovered Projects and Linked machines", () => {
    renderState({ projects: [project] });
    const html = render({ config: inUse, status: connected });
    expect(html).toContain("Connected");
    expect(html).toContain("In use");
    expect(html).not.toContain("Use for T3 Code");
    expect(html).toContain("2 projects");
    expect(html).toContain("1 linked machine");
    expect(html).toContain("http://100.75.158.99:3773/mcp");
    expect(html).toContain("Projects");
    expect(html).toMatch(/title="\/home\/me\/code\/noscrubs"[^>]*>noscrubs</);
    expect(html).toContain("Linked machines");
    expect(html).toContain("sudhanshu-mbp · expired");
    expect(html).toMatch(/aria-expanded="false"[^>]*>.*Delegation defaults/);
    expect(html).not.toContain("Default project");
  });

  test("connected over a mesh relay: subtle `via jalebi` pill with an explanatory tooltip", () => {
    const html = render({ config: inUse, status: { ...connected, viaPeer: "jalebi" } });
    expect(html).toContain("via jalebi</span>");
    expect(html).toContain("Direct port refused; relayed automatically over the Helm mesh to jalebi&#x27;s 127.0.0.1");
    expect(render({ config: inUse, status: connected })).not.toContain("relayed automatically");
  });

  test("refused remote HTTP URL: one-click Switch to suggestedUrl and a copyable fixCommand", () => {
    const refused = T3CodeStatus.parse({
      ...detectedOnly,
      error: "Could not connect to T3 Code at 100.75.158.99:3773 (connect ECONNREFUSED). T3 Code binds 127.0.0.1:3773 by default after updates.",
      suggestedUrl: "https://jalebi.skate-liberty.ts.net/mcp",
      fixCommand: "tailscale serve --bg --https=3773 http://127.0.0.1:3773",
    });
    const html = render({ config: inUse, status: refused });
    expect(html).toContain('aria-label="T3 Code recovery"');
    expect(html).toMatch(/Switch to <span class="font-mono">https:\/\/jalebi\.skate-liberty\.ts\.net\/mcp<\/span><\/button>/);
    expect(html).toContain('aria-label="T3 Code fix command"');
    expect(html).toContain("tailscale serve --bg --https=3773 http://127.0.0.1:3773</code>");
    expect(html).toContain('aria-label="Copy fix command"');

    const onlyFix = render({ config: inUse, status: { ...refused, suggestedUrl: undefined } });
    expect(onlyFix).not.toContain("Switch to");
    expect(onlyFix).toContain("tailscale serve --bg --https=3773");
    const plain = render({ config: inUse, status: detectedOnly });
    expect(plain).not.toContain("T3 Code recovery");
    // Never shown while connected, even if stale hints linger.
    expect(render({ config: inUse, status: { ...connected, fixCommand: refused.fixCommand, suggestedUrl: refused.suggestedUrl } })).not.toContain("Switch to");
  });

  test("badge and summary follow the MCP status", () => {
    expect(t3StatusBadge(notConfigured)).toEqual({ label: "Not configured", tone: "quiet" });
    expect(t3StatusBadge(detectedOnly)).toEqual({ label: "Offline", tone: "warn" });
    expect(t3StatusBadge(connected)).toEqual({ label: "Connected", tone: "ok" });
    expect(t3StatusSummary(connected)).toEqual(["t3code_jalebi", "2 projects", "1 linked machine"]);
    expect(t3StatusSummary(detectedOnly)).toEqual(["t3code_jalebi", "Not answering"]);
  });

  test("saved delegation defaults auto-expand with every field and project suggestions", () => {
    renderState({ projects: [project] });
    const html = render({ config: { ...inUse, defaultProject: "/home/me/code/helm", projectMappings: { core: "/srv/core", "acme/web": "prj_t3_web" } }, status: connected });
    expect(html).toMatch(/aria-expanded="true"[^>]*>.*Delegation defaults/);
    expect(html).toContain("Custom defaults active");
    for (const field of ["Default project", "Project map", "Default worktree", "Default provider", "Default model", "Delegation guidance", "Add mapping"]) {
      expect(html).toContain(field);
    }
    expect(html).toContain('<datalist id="t3-mcp-projects">');
    expect(html).toContain('<option value="/home/me/code/noscrubs">noscrubs</option>');
    expect(html).toMatch(/<option value="core" selected="">Core<\/option>/);
    expect(html).toContain('value="acme/web"');
    expect(html).toContain("Remove mapping 2");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[^<]*Save changes/);
  });

  test("load failures on older pods render a calm optional note", () => {
    const html = renderToStaticMarkup(<T3CodeIntegrationPanel initialError="Unknown method integrations.t3_code.get" />);
    expect(html).toContain("Optional");
    expect(html).toContain("Helm works fully without it");
  });

  test("hasCustomT3Overrides flags any delegation default", () => {
    expect(hasCustomT3Overrides(defaults)).toBe(false);
    expect(hasCustomT3Overrides(inUse)).toBe(false);
    for (const patch of [{ defaultProject: "/x" }, { defaultModel: "m" }, { delegationGuidance: "g" }, { projectMappings: { a: "b" } }]) {
      expect(hasCustomT3Overrides({ ...defaults, ...patch })).toBe(true);
    }
  });
});

describe("T3 Code actions", () => {
  test("load uses the cache; Refresh forces a re-check", async () => {
    const { calls, callSystem } = fakeCallSystem(() => ({ config: defaults, status: notConfigured }));
    await loadT3Code(callSystem);
    await loadT3Code(callSystem, true);
    expect(calls.map((call) => call.input)).toEqual([{ refresh: false }, { refresh: true }]);
  });

  test("toggle, adopt and inline connect call the T3 RPCs", async () => {
    const { calls, callSystem } = fakeCallSystem(() => ({ config: inUse, status: connected }));
    await setT3Enabled(callSystem, true);
    await adoptT3Server(callSystem, "t3code_jalebi");
    await connectT3Server(callSystem, { serverName: "t3code", url: "https://t3.test/mcp", bearerToken: "tok" });
    expect(calls).toEqual([
      { method: "integrations.t3_code.set", input: { config: { enabled: true } } },
      { method: "integrations.t3_code.connect", input: { serverName: "t3code_jalebi" } },
      { method: "integrations.t3_code.connect", input: { serverName: "t3code", url: "https://t3.test/mcp", bearerToken: "tok" } },
    ]);
  });

  test("connect form validation", () => {
    const form = { ...emptyConnectForm(), url: " https://t3.test/mcp " };
    expect(connectInput({ ...form, auth: "none" })).toEqual({ input: { serverName: "t3code", url: "https://t3.test/mcp" } });
    expect(connectInput({ ...form, auth: "oauth" }).input).toEqual({ serverName: "t3code", url: "https://t3.test/mcp", oauth: true });
    expect(connectInput({ ...form, auth: "bearer", token: " abc " }).input?.bearerToken).toBe("abc");
    expect(connectInput({ ...form, auth: "bearer" }).error).toContain("bearer token");
    expect(connectInput({ ...form, url: "ftp://x" }).error).toContain("MCP URL");
    expect(connectInput({ ...form, serverName: "Bad Name" }).error).toContain("Server name");
  });
});

describe("T3 Code save patch", () => {
  const saved: T3CodeConfig = { ...inUse, defaultProject: "/srv/old", defaultModel: "claude-opus-5-5", projectMappings: { core: "/srv/core" } };

  test("an untouched draft is clean", () => {
    expect(t3SavePatch(saved, t3Draft(saved))).toEqual({});
  });

  test("editing, mapping add/remove and clearing a field sends the exact minimal patch", async () => {
    let draft: T3CodeDraft = t3Draft(saved);
    draft = { ...draft, defaultProject: "  /srv/helm  " };
    draft = { ...draft, mappings: [...draft.mappings, { key: "acme/web", value: "prj_t3_web", custom: true }] };
    draft = { ...draft, mappings: draft.mappings.filter((_, i) => i !== 0) };
    draft = { ...draft, defaultModel: "" };
    const patch = t3SavePatch(saved, draft);
    expect(patch).toEqual({ defaultProject: "/srv/helm", defaultModel: null, projectMappings: { "acme/web": "prj_t3_web" } });
    expect(T3CodeConfigPatch.safeParse(patch).success).toBe(true);
    const next = { ...saved, defaultProject: "/srv/helm", defaultModel: undefined, projectMappings: { "acme/web": "prj_t3_web" } };
    const { calls, callSystem } = fakeCallSystem(() => ({ config: next, status: connected }));
    const result = await saveT3Code(callSystem, patch);
    expect(calls).toEqual([{ method: "integrations.t3_code.set", input: { config: patch } }]);
    expect(t3SavePatch(result.config, t3Draft(result.config))).toEqual({});
  });

  test("half-filled or duplicate mappings block Save", () => {
    expect(mappingIssue([{ key: "core", value: "" }])).toContain("both sides");
    expect(mappingIssue([{ key: "core", value: "/a" }, { key: "core", value: "/b" }])).toContain("mapped twice");
    expect(mappingIssue([{ key: "", value: "" }])).toBeUndefined();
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
