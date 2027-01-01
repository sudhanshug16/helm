import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AutomationManifestSchema, type AutomationSummary } from "@helm/protocol";
import { deriveActivityView } from "../lib/activity-tracker";
import { useHelmStore } from "../store/useHelmStore";
import { APPS_MODES, AppsFrame, AppsView } from "../views/AppsView";
import { AutomationsWorkspace, automationNoun, NewAutomationModal } from "../views/AutomationsView";
import { hubAutomationsApi, type CallSystemFn } from "../lib/helm-client";
import { storeHarness } from "./helpers/store";

storeHarness();

const summary = (input: Parameters<typeof AutomationManifestSchema.parse>[0]): AutomationSummary => ({
  manifest: AutomationManifestSchema.parse(input), lastRunAt: null, lastRunStatus: null, recentNPlusOneCount: 0, recentErrorCount: 0,
});
const automation = summary({ id: "deactivation-alert", name: "Deactivation Alert", kind: "headless", triggers: [{ kind: "cron", expression: "0 9 * * 1-5" }] });
const api = hubAutomationsApi((async () => ({})) as unknown as CallSystemFn);

const switchButton = (html: string, label: string) => html.match(new RegExp(`<button[^>]*aria-pressed="(true|false)"[^>]*>${label}</button>`))?.[1];

describe("Apps section frame", () => {
  test("defaults to Apps home with one quiet switcher for Apps and Schedules", () => {
    expect(useHelmStore.getState().appsMode).toBe("apps");
    const html = renderToStaticMarkup(<AppsView />);
    expect(html).toContain('data-apps-mode="apps"');
    expect(html).toContain(">Apps</h1>");
    expect(html).toContain('role="group" aria-label="Apps section"');
    expect(APPS_MODES.map((mode) => mode.label)).toEqual(["Apps", "Schedules"]);
    expect(switchButton(html, "Apps")).toBe("true");
    expect(switchButton(html, "Schedules")).toBe("false");
    expect(html).not.toContain(">Scripted<");
    expect(html).not.toContain(">Automations<");
    expect(html).toContain('aria-label="Apps home"');
    expect(html).toContain("What should it do?");
  });

  test("Automations live under Settings and show headless automations cleanly", () => {
    const html = renderToStaticMarkup(<AutomationsWorkspace kind="headless" api={api} initial={{ automations: [automation] }} />);
    expect(html).toContain("Deactivation Alert");
    expect(html).toContain('aria-label="Search Automations"');
    expect(html).toContain('aria-label="New Automation"');
    expect(html).toContain('aria-current="true" data-automation-id="deactivation-alert"');

    const empty = renderToStaticMarkup(<AutomationsWorkspace kind="headless" api={api} initial={{ automations: [] }} />);
    expect(empty).toContain("No Automations yet");
    expect(empty).toContain("> New Automation</button>");

    const headlessModal = renderToStaticMarkup(<NewAutomationModal api={api} kind="headless" onClose={() => {}} onCreated={() => {}} />);
    expect(headlessModal).toContain("New Automation");
    expect(headlessModal).toContain("Webhook alert");
    expect(headlessModal).toContain("Scheduled report");
    expect(automationNoun("headless").many).toBe("Automations");
  });

  test("Apps focus mode hides the frame's header and switcher", () => {
    const open = renderToStaticMarkup(<AppsFrame mode="apps" focused={false} onSelect={() => {}}><div>body</div></AppsFrame>);
    expect(open).toContain(">Apps</h1>");
    expect(open).toContain('aria-label="Apps section"');
    const focused = renderToStaticMarkup(<AppsFrame mode="apps" focused onSelect={() => {}}><div>body</div></AppsFrame>);
    expect(focused).toContain('data-apps-focused="true"');
    expect(focused).not.toContain("<h1");
    expect(focused).not.toContain('aria-label="Apps section"');
  });

  test("the part on screen stays across leaving and returning", () => {
    const store = useHelmStore.getState();
    store.setAppsMode("schedules");
    store.navigate("board");
    store.navigate("apps");
    expect(useHelmStore.getState()).toMatchObject({ section: "apps", appsMode: "schedules" });
  });

  test("view context: the section reads as Apps; a selected item keeps its id for Talk to Agent", () => {
    const state = useHelmStore.getState();
    expect(deriveActivityView({ ...state, section: "apps", viewDetail: undefined })).toMatchObject({ kind: "app", section: "apps", title: "Apps" });
    expect(deriveActivityView({ ...state, section: "apps", viewDetail: { section: "apps", entityId: "app_1234", title: "Orders" } }))
      .toMatchObject({ kind: "app", title: "Orders", entityId: "app_1234" });
  });
});
