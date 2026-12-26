import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  newId,
  type HubWebhookSource,
  type HubWebhookSourceId,
  type McpServerConfig,
} from "@helm/protocol";
import {
  availableHubWebhookKinds,
  buildHubWebhookCreateInput,
  emptyHubWebhookForm,
  HubWebhooksPanel,
  slugifyWebhookName,
} from "../components/HubWebhooksPanel";
import { useDeveloperMode } from "../lib/dev-mode";
import { type HelmState } from "../store/useHelmStore";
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
});

const slackSource: HubWebhookSource = {
  id: newId("hubWebhookSource") as HubWebhookSourceId,
  slug: "team-slack",
  name: "Team Slack",
  kind: "slack",
  scope: "shared",
  hasSecret: true,
  defaultTopic: "slack",
  enabled: true,
  webhookUrl: "https://hub.example.com/webhooks/team-slack",
  createdAt: "2026-12-26T08:00:00.000Z",
  updatedAt: "2026-12-26T08:00:00.000Z",
};

const linearSource: HubWebhookSource = {
  id: newId("hubWebhookSource") as HubWebhookSourceId,
  slug: "linear-issues",
  name: "Linear Issues",
  kind: "generic",
  scope: "shared",
  hasSecret: true,
  defaultTopic: "linear.issue",
  linkKind: "linear_issue",
  externalIdPath: "data.id",
  enabled: true,
  webhookUrl: "https://hub.example.com/webhooks/linear-issues",
  createdAt: "2026-12-26T08:10:00.000Z",
  updatedAt: "2026-12-26T08:10:00.000Z",
};

const githubSource: HubWebhookSource = {
  id: newId("hubWebhookSource") as HubWebhookSourceId,
  slug: "github-prs",
  name: "GitHub PRs",
  kind: "github",
  scope: "shared",
  hasSecret: true,
  defaultTopic: "github",
  enabled: true,
  webhookUrl: "https://hub.example.com/webhooks/github-prs",
  createdAt: "2026-12-26T08:20:00.000Z",
  updatedAt: "2026-12-26T08:20:00.000Z",
};

describe("HubWebhooksPanel pure helpers", () => {
  test("slugifyWebhookName produces URL-safe lowercase slugs", () => {
    expect(slugifyWebhookName("Linear Issues!")).toBe("linear-issues");
    expect(slugifyWebhookName("  Stripe_Billing  ")).toBe("stripe_billing");
  });

  test("availableHubWebhookKinds gates GitHub behind Developer Mode", () => {
    expect(availableHubWebhookKinds(false)).toEqual(["slack", "generic"]);
    expect(availableHubWebhookKinds(true)).toEqual(["slack", "generic", "github"]);
  });

  test("buildHubWebhookCreateInput validates fields and shapes hub.webhooks.create payload", () => {
    expect(buildHubWebhookCreateInput(emptyHubWebhookForm(), false).error).toContain("name");

    expect(
      buildHubWebhookCreateInput(
        {
          ...emptyHubWebhookForm(),
          name: "Linear",
          slug: "Bad Slug!",
        },
        false,
      ).error,
    ).toContain("Slug");

    expect(
      buildHubWebhookCreateInput(
        {
          ...emptyHubWebhookForm(),
          name: "Linear",
          kind: "generic",
          linkKind: "INVALID KIND",
        },
        false,
      ).error,
    ).toContain("Link kind");

    expect(
      buildHubWebhookCreateInput(
        {
          ...emptyHubWebhookForm(),
          name: "Linear Issues",
          slug: "linear-issues",
          kind: "generic",
          scope: "shared",
          linkKind: "linear_issue",
          externalIdPath: "data.id",
          defaultTopic: "linear.issue",
          generateSecret: true,
        },
        false,
      ),
    ).toEqual({
      input: {
        name: "Linear Issues",
        slug: "linear-issues",
        kind: "generic",
        scope: "shared",
        enabled: true,
        generateSecret: true,
        linkKind: "linear_issue",
        externalIdPath: "data.id",
        defaultTopic: "linear.issue",
      },
    });
  });
});

describe("HubWebhooksPanel SSR & DOM flows", () => {
  let dom: TestDom;
  beforeAll(async () => {
    dom = await installDom();
  });
  afterEach(async () => {
    await dom.cleanup();
    useDeveloperMode.getState().resetForTests();
  });
  afterAll(() => dom.restore());

  test("lists configured sources and offers GitHub in create form only when Developer Mode is enabled", () => {
    const offHtml = renderToStaticMarkup(
      <HubWebhooksPanel initialSources={[slackSource, linearSource, githubSource]} defaultShowCreate />,
    );
    expect(offHtml).toContain("Team Slack");
    expect(offHtml).toContain("Linear Issues");
    expect(offHtml).toContain("https://hub.example.com/webhooks/linear-issues");
    expect(offHtml).toContain("linear_issue");
    expect(offHtml).toContain("data.id");
    // Create form options exclude GitHub when Developer Mode is off
    const offSelect = offHtml.match(/<select[^>]*aria-label="Webhook kind"[^>]*>.*?<\/select>/)?.[0] ?? "";
    expect(offSelect).toContain("Slack");
    expect(offSelect).toContain("Generic event source");
    expect(offSelect).not.toContain('value="github"');

    useDeveloperMode.getState().setDeveloperMode(true);
    const onHtml = renderToStaticMarkup(
      <HubWebhooksPanel initialSources={[slackSource]} defaultShowCreate />,
    );
    const onSelect = onHtml.match(/<select[^>]*aria-label="Webhook kind"[^>]*>.*?<\/select>/)?.[0] ?? "";
    expect(onSelect).toContain('value="github"');
  });

  test("creates a generic Hub webhook with one-time secret reveal, toggles enabled, and deletes", async () => {
    const calls: { method: string; input: unknown }[] = [];
    const created: HubWebhookSource = {
      ...linearSource,
      id: newId("hubWebhookSource") as HubWebhookSourceId,
      slug: "stripe-events",
      name: "Stripe Events",
      linkKind: "stripe_event",
      externalIdPath: "data.object.id",
      webhookUrl: "https://hub.example.com/webhooks/stripe-events",
    };

    renderState({
      callSystem: (async (method: string, input: unknown) => {
        calls.push({ method, input });
        if (method === "hub.webhooks.create") return { source: created, secret: "whsec_stripe_once" };
        if (method === "hub.webhooks.update") {
          const { id, enabled } = input as { id: HubWebhookSourceId; enabled: boolean };
          const target = id === created.id ? created : slackSource;
          return { source: { ...target, enabled } };
        }
        if (method === "hub.webhooks.delete") return { deleted: true };
        throw new Error(`unexpected ${method}`);
      }) as unknown as HelmState["callSystem"],
    });

    const view = await dom.mount(<HubWebhooksPanel initialSources={[slackSource]} defaultShowCreate />);

    await type(field(view.container, "Webhook name"), "Stripe Events");
    await type(field(view.container, "Webhook slug"), "stripe-events");
    await type(field(view.container, "Webhook link kind"), "stripe_event");
    await type(field(view.container, "External ID JSON path"), "data.object.id");
    await click(button(view.container, "Create webhook"));
    await act(async () => {
      await Promise.resolve();
    });

    expect(calls[0]).toEqual({
      method: "hub.webhooks.create",
      input: {
        name: "Stripe Events",
        slug: "stripe-events",
        kind: "generic",
        scope: "shared",
        enabled: true,
        generateSecret: true,
        linkKind: "stripe_event",
        externalIdPath: "data.object.id",
      },
    });

    // One-time secret + URL banner appears
    const banner = view.container.querySelector('[aria-label="New Hub webhook credentials"]');
    expect(banner?.textContent).toContain("https://hub.example.com/webhooks/stripe-events");
    expect(banner?.textContent).toContain("whsec_stripe_once");
    expect(view.container.querySelector(`[data-hub-webhook="${created.id}"]`)).not.toBeNull();

    // Pause Slack webhook
    await click(button(view.container, "Pause Team Slack"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.at(-1)).toEqual({
      method: "hub.webhooks.update",
      input: { id: slackSource.id, enabled: false },
    });

    // Two-step delete
    await click(button(view.container, "Delete Team Slack"));
    await click(button(view.container, "Delete?"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.at(-1)).toEqual({
      method: "hub.webhooks.delete",
      input: { id: slackSource.id },
    });
    expect(view.container.querySelector(`[data-hub-webhook="${slackSource.id}"]`)).toBeNull();
  });

  test("renders calm note when Helm Hub is not connected", () => {
    const html = renderToStaticMarkup(<HubWebhooksPanel initialError="Helm Hub is not configured." />);
    expect(html).toContain("Connect Helm Hub in Settings → Helm Hub");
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
    expect(offHtml).toContain("Helm Hub webhooks");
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
    expect(onHtml).toContain("Helm Hub webhooks");

    expect(renderToStaticMarkup(<HarnessesPanel />)).toContain("ACP harnesses");
    expect(renderToStaticMarkup(<CliPanel />)).toContain("Discovered CLIs");
    expect(renderToStaticMarkup(<ImportersPanel />)).toContain("Import history");
    expect(renderToStaticMarkup(<BrowserControlPanel />)).toContain("Browser control");
  });
});
