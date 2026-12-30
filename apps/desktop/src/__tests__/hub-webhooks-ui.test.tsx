import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, nowIso, type HubWebhook, type HubWebhookCreateInput, type HubWebhookId, type McpServerConfig } from "@helm/protocol";
import { GithubIntegrationPanel } from "../components/GithubIntegrationPanel";
import { HubWebhooksPanel, hubWebhookInput, type HubWebhookForm } from "../components/HubWebhooksPanel";
import { useDeveloperMode } from "../lib/dev-mode";
import { resetHubWebhooksForTests, secretAtRisk } from "../lib/hub-webhooks";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import {
  BrowserControlPanel,
  CliPanel,
  HarnessesPanel,
  ImportersPanel,
  IntegrationsSettings,
} from "../views/SystemIntegrations";
import { button, click, field, installDom, type, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();

afterEach(() => {
  useDeveloperMode.getState().resetForTests();
  resetHubWebhooksForTests();
});

test("what a new webhook asks the Hub for", () => {
  const form = (patch: Partial<HubWebhookForm>): HubWebhookForm => ({ kind: "generic", name: "X", slackSecret: "", defaultTopic: "", linkKind: "", externalIdPath: "", signatureHeader: "", ...patch });
  expect(hubWebhookInput(form({ kind: "github", name: " PRs ", linkKind: "ignored" })).input).toEqual({ kind: "github", name: "PRs" });
  expect(hubWebhookInput(form({ kind: "slack", slackSecret: " signing-secret " })).input).toEqual({ kind: "slack", name: "X", slackSecret: "signing-secret" });
  expect(hubWebhookInput(form({ linkKind: "linear_issue", externalIdPath: "data.id" })).input).toEqual({ kind: "generic", name: "X", linkKind: "linear_issue", externalIdPath: "data.id" });
  for (const wrong of [{ name: " " }, { kind: "slack" as const }, { linkKind: "Not Ok" }, { externalIdPath: "a..b" }, { signatureHeader: "a b" }]) expect(hubWebhookInput(form(wrong)).error).toBeTruthy();
});

describe("webhooks on screen", () => {
  let dom: TestDom, copied: string[], hub: HubWebhook[], calls: string[], notices: string[], made: number;
  beforeAll(async () => { dom = await installDom(); });
  afterEach(() => dom.cleanup());
  afterAll(() => dom.restore());
  beforeEach(() => {
    [copied, hub, calls, notices, made] = [[], [], [], [], 0];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
    const find = (id: string) => hub.find((w) => w.id === id)!;
    const methods: Record<string, (input: any) => unknown> = {
      "hub.webhooks.list": () => ({ webhooks: [...hub] }),
      "hub.webhooks.create": ({ slackSecret, ...input }: HubWebhookCreateInput) => {
        const webhook = { id: newId("hubWebhook") as HubWebhookId, defaultTopic: "", enabled: true, url: `https://hub.example.com/webhooks/address-${++made}`, createdAt: nowIso(), updatedAt: nowIso(), ...input } as HubWebhook;
        hub.unshift(webhook);
        return { webhook, ...(!slackSecret && { secret: `whsec_${made}` }) };
      },
      "hub.webhooks.update": ({ id, ...patch }) => ({ webhook: Object.assign(find(id), patch) && { ...find(id) } }),
      "hub.webhooks.newSecret": ({ id }) => ({ webhook: { ...find(id) }, secret: `whsec_${++made}` }),
      "hub.webhooks.delete": ({ id }) => { hub = hub.filter((w) => w.id !== id); return { deleted: true }; },
    };
    renderState({
      notify: ((text: string) => { notices.push(text); }) as unknown as HelmState["notify"],
      callSystem: (async (method: string, input: unknown) => { calls.push(method); if (!methods[method]) throw new Error(`unexpected ${method}`); return methods[method](input); }) as unknown as HelmState["callSystem"],
    });
  });
  const settle = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
  const open = async () => { const view = await dom.mount(<HubWebhooksPanel />); await settle(); return view; };
  const press = async (root: ParentNode, name: string) => { await click(button(root, name)); await settle(); };
  const create = async (root: ParentNode, name: string) => { await press(root, "New webhook"); await act(async () => { const kind = root.querySelector<HTMLSelectElement>("select")!; kind.value = "generic"; kind.dispatchEvent(new Event("change", { bubbles: true })); }); await type(field(root, "Webhook name"), name); await press(root, "Create"); };
  const leave = () => { const event = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; };

  test("a new one shows its address and, once, its secret; closing it uncopied asks, and leaving says where it is", async () => {
    const { container, unmount } = await open();
    expect(container.textContent).toContain("No webhooks yet");
    await create(container, "Linear issues");
    expect(container.textContent).toContain("https://hub.example.com/webhooks/address-1");
    expect(container.textContent).toContain("whsec_1");
    expect(leave()).toBe(true);
    await press(container, "Done");
    expect(container.textContent).toContain("You haven’t copied the secret");
    await press(container, "Keep it here");

    // Another one would push it out.
    await create(container, "Second");
    expect([hub.length, notices.at(-1)]).toEqual([1, "Copy the secret of Linear issues first. It can’t be shown again."]);

    // Leaving the page keeps it, and says so. Coming back it is still there.
    await unmount(); await settle();
    expect(notices.at(-1)).toContain("The secret of Linear issues isn’t copied yet");
    const back = await open();
    expect(back.container.textContent).toContain("whsec_1");
    await press(back.container, "Copy secret of Linear issues");
    expect([copied, leave()]).toEqual([["whsec_1"], false]);
    await press(back.container, "Done");
    expect([back.container.textContent!.includes("whsec_1"), secretAtRisk()]).toEqual([false, undefined]);
  });

  test("a new secret says first that the old one stops, and keeps the address", async () => {
    const { container } = await open();
    await create(container, "CI"); await press(container, "Copy secret of CI"); await press(container, "Done");
    await press(container, "New secret for CI");
    expect(container.textContent).toContain("The old one stops working at once");
    expect(calls).not.toContain("hub.webhooks.newSecret");
    await press(container, "Make a new secret");
    expect(container.textContent).toContain("whsec_2");
    expect(container.textContent).toContain("address-1");
  });

  test("Slack's own secret is asked for, sent, and never shown", async () => {
    const { container } = await open();
    await press(container, "New webhook");
    await type(field(container, "Webhook name"), "Team"); await press(container, "Create");
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Signing Secret");
    await type(field(container, "Slack’s signing secret"), "from-slack-app"); await press(container, "Create");
    expect(hub.map((w) => w.kind)).toEqual(["slack"]);
    expect(container.innerHTML).not.toContain("from-slack-app");
  });

  test("the GitHub panel and the Webhooks panel show one list; a deleted one is gone from both, and can be made again", async () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const config = { enabled: true, authMode: "auto", pollIntervalSec: 45, autoWake: true, autoShipOnMerge: true, wakeOnMerge: true, watchIssueComments: true, watchReviewComments: true, watchReviews: true, ignoreLogins: [], ignoreSelf: true } as const;
    const { container } = await dom.mount(<>
      <section id="hub"><HubWebhooksPanel /></section>
      <section id="github"><GithubIntegrationPanel initial={{ config: { ...config, ignoreLogins: [] }, status: { configured: false, enabled: true, authSource: "none", watchedPrCount: 0 } }} /></section>
    </>);
    await settle();
    const all = container.querySelector("#hub")!, github = container.querySelector("#github")!;
    await press(github, "New webhook"); await type(field(github, "Webhook name"), "PRs"); await press(github, "Create");
    for (const panel of [all, github]) { expect(panel.textContent).toContain("address-1"); expect(panel.textContent).toContain("whsec_1"); }
    expect(github.textContent).toContain("Hub webhook");
    await press(all, "Copy secret of PRs");
    await press(all, "Delete PRs"); await press(all, "Delete");
    for (const panel of [all, github]) { expect(panel.textContent).not.toContain("address-1"); expect(panel.textContent).toContain("PRs is deleted."); }
    expect(github.textContent).not.toContain("Hub webhook");
    await press(github, "Create again"); await press(github, "Create");
    expect(all.textContent).toContain("address-2");
    expect(all.textContent).not.toContain("is deleted");
  });

  test("pausing, and what another pod's owner sees", async () => {
    const { container } = await open();
    await create(container, "CI"); await press(container, "Copy secret of CI"); await press(container, "Pause CI");
    expect([hub[0]!.enabled, container.textContent!.includes("Paused")]).toEqual([false, true]);
    const mine = hub, home = useHelmStore.getState().origin;
    await press(container, "New secret for CI"); await press(container, "Make a new secret");
    hub = [];
    await act(async () => { useHelmStore.setState({ origin: "http://other.pod:4242" }); }); await settle();
    expect(container.textContent).not.toContain("address-1");
    expect(container.textContent).not.toContain("whsec_2");
    // Nobody copied it: it is said, and it is there on going back.
    expect(notices.at(-1)).toContain("The secret of CI isn’t copied yet");
    hub = mine;
    await act(async () => { useHelmStore.setState({ origin: home }); }); await settle();
    expect(container.textContent).toContain("whsec_2");
  });

  test("a list that was asked for before something changed doesn't undo it", async () => {
    const { container } = await open(), answer = useHelmStore.getState().callSystem as unknown as (method: string, input: unknown) => Promise<unknown>;
    let release: () => void = () => {}, slow = true;
    renderState({ callSystem: (async (method: string, input: unknown) => {
      const result = await answer(method, input);
      if (method === "hub.webhooks.list" && slow) { slow = false; await new Promise<void>((done) => { release = done; }); }
      return result;
    }) as unknown as HelmState["callSystem"] });
    await click(button(container, "Refresh webhooks"));
    await create(container, "CI");
    release(); await settle();
    expect(container.textContent).toContain("whsec_1");
  });

  test("without a Hub it says where to connect one", async () => {
    renderState({ callSystem: (async () => { throw new Error("Helm Hub is not connected"); }) as unknown as HelmState["callSystem"] });
    expect((await open()).container.textContent).toContain("Helm Hub is not connected. Connect it in Settings");
  });
});

describe("SystemIntegrations Developer Mode gating", () => {
  test("gates Diagnostics, GitHub PRs, T3 Code, Recent events, MCP servers, Harnesses, CLI, Importers, and Browser control behind Developer Mode", () => {
    const mcp = {
      id: "linear",
      name: "Linear MCP",
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      enabled: true,
      headers: {},
    } as unknown as McpServerConfig;
    renderState({
      mcpServers: [mcp],
      callSystem: (async () => {
        throw new Error("offline");
      }) as unknown as HelmState["callSystem"],
    });

    // Developer Mode OFF: everyday integrations remain visible, dev panels stay hidden.
    const offHtml = renderToStaticMarkup(<IntegrationsSettings />);
    expect(offHtml).toContain("Event connectors");
    expect(offHtml).toContain("Routing rules");
    expect(offHtml).toContain(">Webhooks<");
    expect(offHtml).toContain("Slack Workspace Tools");
    expect(offHtml).not.toContain("Checking pod health");
    expect(offHtml).not.toContain(">GitHub PRs<");
    expect(offHtml).not.toContain(">T3 Code<");
    expect(offHtml).not.toContain(">Recent events<");
    expect(offHtml).not.toContain(">MCP servers<");
    expect(offHtml).not.toContain("Linear MCP");

    expect(renderToStaticMarkup(<HarnessesPanel />)).toBe("");
    expect(renderToStaticMarkup(<CliPanel />)).toBe("");
    expect(renderToStaticMarkup(<ImportersPanel />)).toBe("");
    expect(renderToStaticMarkup(<BrowserControlPanel />)).toBe("");

    // Developer Mode ON: all dev panels appear.
    useDeveloperMode.getState().setDeveloperMode(true);
    const onHtml = renderToStaticMarkup(<IntegrationsSettings />);
    expect(onHtml).toContain("Checking pod health");
    expect(onHtml).toContain(">GitHub PRs<");
    expect(onHtml).toContain(">T3 Code<");
    expect(onHtml).toContain(">Recent events<");
    expect(onHtml).toContain(">MCP servers<");
    expect(onHtml).toContain("Linear MCP");
    expect(onHtml).toContain(">Webhooks<");

    expect(renderToStaticMarkup(<HarnessesPanel />)).toContain("ACP harnesses");
    expect(renderToStaticMarkup(<CliPanel />)).toContain("Discovered CLIs");
    expect(renderToStaticMarkup(<ImportersPanel />)).toContain("Import history");
    expect(renderToStaticMarkup(<BrowserControlPanel />)).toContain("Browser control");
  });
});
