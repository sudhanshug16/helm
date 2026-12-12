import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { MacroManifestSchema, MacroSourceSchema, type MacroSummary } from "@helm/protocol";
import { sections } from "../components/AppShell";
import { PrimaryNav } from "../components/SidebarNav";
import { deriveActivityView } from "../lib/activity-tracker";
import { resolveSidebarItems } from "../lib/sidebar-order";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { APPS_MODES, AppsFrame, AppsView, appsModeKind } from "../views/AppsView";
import { macroNoun, NewMacroModal } from "../views/MacrosView";
import { StudioWorkspace } from "../views/studio/StudioWorkspace";
import { hubMacrosApi, type CallSystemFn } from "../lib/helm-client";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

const summary = (input: Parameters<typeof MacroManifestSchema.parse>[0]): MacroSummary => ({
  manifest: MacroManifestSchema.parse(input), lastRunAt: null, lastRunStatus: null, recentNPlusOneCount: 0, recentErrorCount: 0,
});
const structured = summary({ id: "scrubbers", name: "Scrubber Admin", kind: "ui" });
const sandbox = summary({ id: "board-ui", name: "Custom Board", kind: "ui", uiMode: "sandbox", uiEntryFile: "ui.html" });
const automation = summary({ id: "deactivation-alert", name: "Deactivation Alert", kind: "headless", triggers: [{ kind: "cron", expression: "0 9 * * 1-5" }] });
const macros = [structured, sandbox, automation];
const api = hubMacrosApi((async () => ({})) as unknown as CallSystemFn);

/** The `aria-pressed` switcher button for one Apps part. */
/** `aria-selected` of the detail tab whose visible label is `label`. */
const tabState = (html: string, label: string) => html.split('role="tab" ').slice(1)
  .find((chunk) => chunk.split("</button>")[0]!.endsWith(`</svg>${label}`))?.match(/^aria-selected="(true|false)"/)?.[1];
const switchButton = (html: string, label: string) => html.match(new RegExp(`<button[^>]*aria-pressed="(true|false)"[^>]*>${label}</button>`))?.[1];

describe("Apps section frame", () => {
  test("Apps replaces Macros in the nav without changing the `macros` id, order or ⌘4", () => {
    expect(sections.at(-1)).toMatchObject({ id: "macros", label: "Apps" });
    expect(resolveSidebarItems([], []).map((item) => item.key)).toEqual(["section:browser", "section:board", "section:inbox", "section:macros"]);
    const nav = renderToStaticMarkup(<PrimaryNav count={0} boardWaiting={false} />);
    const row = nav.slice(nav.indexOf('data-sidebar-key="section:macros"'));
    expect(row).toMatch(/title="Apps[^"]*4/);
    expect(row).toContain(">Apps</span>");
    expect(nav).not.toMatch(/>Macros</);
    // Sites (Slack, Gmail…) are a separate sidebar group, not "Apps".
    expect(nav).toContain('aria-label="Add site"');
    expect(nav).not.toContain("Apps &amp; Workspace");
  });

  test("defaults to Apps (Studio) with one quiet switcher for Scripted and Automations", () => {
    expect(useHelmStore.getState().appsMode).toBe("apps");
    const html = renderToStaticMarkup(<AppsView />);
    expect(html).toContain('data-apps-mode="apps"');
    expect(html).toContain(">Apps</h1>");
    expect(html).toContain('role="group" aria-label="Apps section"');
    expect(APPS_MODES.map((mode) => mode.label)).toEqual(["Apps", "Scripted", "Automations"]);
    expect(switchButton(html, "Apps")).toBe("true");
    expect(switchButton(html, "Scripted")).toBe("false");
    expect(switchButton(html, "Automations")).toBe("false");
    // The default slot is Studio, not the macro list.
    expect(html).toContain('aria-label="Apps library"');
    expect(html).not.toContain("Search scripted apps");
  });

  test("Scripted lists structured and sandbox UI scripts only; Automations lists headless only", () => {
    expect(appsModeKind("scripted")).toBe("ui");
    expect(appsModeKind("automations")).toBe("headless");

    const scripted = renderToStaticMarkup(<AppsView initialMode="scripted" api={api} macrosInitial={{ macros }} />);
    expect(switchButton(scripted, "Scripted")).toBe("true");
    expect(scripted).toContain("Scrubber Admin");
    expect(scripted).toContain("Custom Board");
    expect(scripted).not.toContain("Deactivation Alert");
    expect(scripted).toContain('aria-label="Search scripted apps"');
    expect(scripted).toContain('aria-label="New scripted app"');
    expect(scripted).not.toContain('aria-label="Kind"');
    expect(scripted).not.toContain('aria-label="Apps library"');

    const automations = renderToStaticMarkup(<AppsView initialMode="automations" api={api} macrosInitial={{ macros }} />);
    expect(switchButton(automations, "Automations")).toBe("true");
    expect(automations).toContain("Deactivation Alert");
    expect(automations).not.toContain("Scrubber Admin");
    expect(automations).toContain('aria-label="Search Automations"');
    expect(automations).toContain('aria-label="New Automation"');

    // The first in-scope item is selected, never one of the other kind.
    expect(automations).toContain('aria-current="true" data-macro-id="deactivation-alert"');
    expect(scripted).toContain('aria-current="true" data-macro-id="scrubbers"');
  });

  test("a sandbox scripted app keeps its full detail view (live app, runs, code)", () => {
    const html = renderToStaticMarkup(<AppsView initialMode="scripted" api={api} macrosInitial={{ macros, selectedId: "board-ui",
      detail: { source: MacroSourceSchema.parse({ manifest: sandbox.manifest, code: "export default {}", uiCode: "<p>hi</p>" }), summary: sandbox } }} />);
    expect(html).toContain('<span class="pill">Sandbox</span>');
    expect(html).toContain('role="tablist" aria-label="Custom Board sections"');
    expect([tabState(html, "App"), tabState(html, "Runs"), tabState(html, "Code")]).toEqual(["true", "false", "false"]);
    expect(html).toContain("Publish to Shared");
  });

  test("empty Automations shows a direct create action, not a blank pane", () => {
    const html = renderToStaticMarkup(<AppsView initialMode="automations" api={api} macrosInitial={{ macros: [structured] }} />);
    expect(html).toContain("No Automations yet");
    expect(html).toContain("> New Automation</button>");
  });

  test("New dialogs offer only their own kind's templates", () => {
    const ui = renderToStaticMarkup(<NewMacroModal api={api} kind="ui" onClose={() => {}} onCreated={() => {}} />);
    expect(ui).toContain("New scripted app");
    expect(ui).toContain("Structured screen");
    expect(ui).toContain("Sandboxed custom UI");
    expect(ui).not.toContain("Webhook alert");
    const headless = renderToStaticMarkup(<NewMacroModal api={api} kind="headless" onClose={() => {}} onCreated={() => {}} />);
    expect(headless).toContain("New Automation");
    expect(headless).toContain("Webhook alert");
    expect(headless).toContain("Scheduled report");
    expect(headless).not.toContain("Structured screen");
    expect(macroNoun("headless").many).toBe("Automations");
  });

  test("Studio focus mode hides the frame's header and switcher", () => {
    const open = renderToStaticMarkup(<AppsFrame mode="apps" focused={false} onSelect={() => {}}><StudioWorkspace /></AppsFrame>);
    expect(open).toContain(">Apps</h1>");
    expect(open).toContain('aria-label="Apps section"');
    const focused = renderToStaticMarkup(<AppsFrame mode="apps" focused onSelect={() => {}}><StudioWorkspace /></AppsFrame>);
    expect(focused).toContain('data-apps-focused="true"');
    expect(focused).not.toContain("<h1");
    expect(focused).not.toContain('aria-label="Apps section"');
    expect(focused).toContain('aria-label="Apps library"');
    // Studio's contract: named export, no required props, optional onFocusModeChange. The real library
    // renders (no placeholder) and offers both ways to start an App.
    const studio = renderToStaticMarkup(<StudioWorkspace onFocusModeChange={() => {}} />);
    expect(studio).not.toContain("data-studio-placeholder");
    expect(studio).toContain('aria-label="Apps library"');
    expect(studio).toContain('aria-label="Start a new App"');
    expect(studio).toContain("Blank App");
    expect(studio).toContain('aria-label="Loading Apps"');
  });

  test("openApps lands on a given part and keeps it across leaving and returning (⌘4 / navigate)", () => {
    const store = useHelmStore.getState();
    store.openApps("automations");
    expect(useHelmStore.getState()).toMatchObject({ section: "macros", appsMode: "automations" });
    store.navigate("board");
    store.navigate("macros");
    expect(useHelmStore.getState()).toMatchObject({ section: "macros", appsMode: "automations" });
    store.setAppsMode("apps");
    store.openApps();
    expect(useHelmStore.getState().appsMode).toBe("apps");
  });

  test("view context: the section reads as Apps; a selected script keeps its id for Talk to Agent", () => {
    const state = useHelmStore.getState();
    expect(deriveActivityView({ ...state, section: "macros", viewDetail: undefined })).toMatchObject({ kind: "macro", section: "macros", title: "Apps" });
    expect(deriveActivityView({ ...state, section: "macros", viewDetail: { section: "macros", entityId: "scrubbers", title: "Scrubber Admin" } }))
      .toMatchObject({ kind: "macro", title: "Scrubber Admin", entityId: "scrubbers" });
  });

  test("the shell routes the Apps section to AppsView and the palette names it Apps", () => {
    const shell = readFileSync(join(import.meta.dir, "../components/AppShell.tsx"), "utf8");
    expect(shell).toContain('section === "macros" ? <AppsView />');
    expect(shell).not.toContain("<MacrosView");
    const palette = readFileSync(join(import.meta.dir, "../components/CommandPalette.tsx"), "utf8");
    expect(palette).toContain('{ id: "macros", label: "Apps", icon: Blocks, shortcut: 4 }');
    expect(palette).toContain('openApps("automations")');
    expect(palette).toContain('openApps("scripted")');
    expect(palette).toContain('group: "Sites"');
  });
});
