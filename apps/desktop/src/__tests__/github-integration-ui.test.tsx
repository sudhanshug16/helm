import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  GithubIntegrationConfig,
  GithubIntegrationStatus,
  newId,
  type ConnectorConfig,
  type HubWebhookSource,
  type HubWebhookSourceId,
} from "@helm/protocol";
import { ConnectorEditor } from "../components/ConnectorForm";
import {
  buildGithubPollingPatch,
  findGithubWebhookSource,
  formatIgnoreLogins,
  GithubIntegrationPanel,
  githubStatusBadge,
  parseIgnoreLogins,
  type GithubIntegrationSnapshot,
} from "../components/GithubIntegrationPanel";
import { type HelmState } from "../store/useHelmStore";
import { button, click, field, installDom, type, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();

const baseConfig = GithubIntegrationConfig.parse({});
const baseStatus = GithubIntegrationStatus.parse({
  configured: false,
  enabled: false,
  authSource: "none",
  watchedPrCount: 0,
});

const existingGithubWebhook: HubWebhookSource = {
  id: newId("hubWebhookSource") as HubWebhookSourceId,
  slug: "github-prs",
  name: "GitHub PRs",
  kind: "github",
  scope: "shared",
  hasSecret: true,
  defaultTopic: "github",
  enabled: true,
  webhookUrl: "https://hub.example.com/webhooks/github-prs",
  createdAt: "2026-12-26T08:00:00.000Z",
  updatedAt: "2026-12-26T08:00:00.000Z",
};

describe("GithubIntegrationPanel pure helpers", () => {
  test("parseIgnoreLogins & formatIgnoreLogins normalize and deduplicate logins", () => {
    expect(parseIgnoreLogins(" dependabot[bot], renovate[bot], Dependabot[bot]\n , github-actions[bot] ")).toEqual([
      "dependabot[bot]",
      "renovate[bot]",
      "github-actions[bot]",
    ]);
    expect(formatIgnoreLogins(["dependabot[bot]", "renovate[bot]"])).toBe("dependabot[bot], renovate[bot]");
  });

  test("findGithubWebhookSource matches configured slug first then falls back to first github source", () => {
    const slack: HubWebhookSource = { ...existingGithubWebhook, id: newId("hubWebhookSource") as HubWebhookSourceId, slug: "slack", kind: "slack" };
    const otherGh: HubWebhookSource = { ...existingGithubWebhook, id: newId("hubWebhookSource") as HubWebhookSourceId, slug: "gh-alt", kind: "github" };
    expect(findGithubWebhookSource([slack, otherGh, existingGithubWebhook], "github-prs")?.slug).toBe("github-prs");
    expect(findGithubWebhookSource([slack, otherGh, existingGithubWebhook], "missing")?.slug).toBe("gh-alt");
    expect(findGithubWebhookSource([slack])).toBeUndefined();
  });

  test("githubStatusBadge summarizes webhook, polling, disabled, and error states", () => {
    expect(githubStatusBadge({ config: baseConfig, status: baseStatus })).toEqual({ label: "Not configured", tone: "quiet" });
    expect(githubStatusBadge({ config: { ...baseConfig, enabled: true }, status: baseStatus }, existingGithubWebhook)).toEqual({
      label: "Hub webhook",
      tone: "ok",
    });
    expect(
      githubStatusBadge({
        config: { ...baseConfig, enabled: true },
        status: { ...baseStatus, enabled: true, configured: true, authSource: "pat" },
      }),
    ).toEqual({ label: "Connected", tone: "ok" });
    expect(
      githubStatusBadge({
        config: { ...baseConfig, enabled: true },
        status: { ...baseStatus, lastError: "HTTP 403 rate limited" },
      }),
    ).toEqual({ label: "Error", tone: "bad" });
  });

  test("buildGithubPollingPatch validates interval bounds and emits minimal patches", () => {
    expect(buildGithubPollingPatch(baseConfig, { authMode: "auto", pollIntervalSec: "45" })).toEqual({ patch: {} });
    expect(buildGithubPollingPatch(baseConfig, { authMode: "pat", pollIntervalSec: "120" })).toEqual({
      patch: { authMode: "pat", pollIntervalSec: 120 },
    });
    expect(buildGithubPollingPatch(baseConfig, { authMode: "auto", pollIntervalSec: "5" }).error).toContain("15 and 3600");
    expect(buildGithubPollingPatch(baseConfig, { authMode: "auto", pollIntervalSec: "9999" }).error).toContain("15 and 3600");
  });
});

describe("GithubIntegrationPanel SSR rendering", () => {
  test("Hub-first layout shows 1-click Create GitHub Webhook button when none exists and copyable URL when configured", () => {
    const emptyHtml = renderToStaticMarkup(
      <GithubIntegrationPanel initial={{ config: baseConfig, status: baseStatus }} initialWebhooks={[]} />,
    );
    expect(emptyHtml).toContain("Helm Hub Durable Webhook");
    expect(emptyHtml).toContain("Create GitHub Webhook on Helm Hub");
    expect(emptyHtml).toContain("Enable GitHub PR watching");
    expect(emptyHtml).toContain("Wake agent on PR comments &amp; reviews");
    expect(emptyHtml).toContain("Auto-ship linked task on PR merge");
    expect(emptyHtml).toContain("Wake agent on PR merge");
    expect(emptyHtml).toContain("Fallback API Polling");
    expect(emptyHtml).toMatch(/aria-expanded="false"[^>]*>.*Fallback API Polling/);

    const withHookHtml = renderToStaticMarkup(
      <GithubIntegrationPanel
        initial={{
          config: { ...baseConfig, enabled: true, hubWebhookSlug: "github-prs" },
          status: { ...baseStatus, enabled: true, configured: true, watchedPrCount: 3 },
        }}
        initialWebhooks={[existingGithubWebhook]}
      />,
    );
    expect(withHookHtml).toContain("https://hub.example.com/webhooks/github-prs");
    expect(withHookHtml).toContain("Hub webhook");
    expect(withHookHtml).toContain("HMAC signed");
    expect(withHookHtml).toContain("3 watched PRs");
    expect(withHookHtml).not.toContain("Create GitHub Webhook on Helm Hub");
  });

  test("load errors on older pods render a calm optional fallback", () => {
    const html = renderToStaticMarkup(<GithubIntegrationPanel initialError="Unknown method integrations.github.get" />);
    expect(html).toContain("Optional");
    expect(html).toContain("Update helmd to enable PR watching");
  });
});

describe("GithubIntegrationPanel DOM interactions", () => {
  let dom: TestDom;
  beforeAll(async () => {
    dom = await installDom();
  });
  afterEach(async () => {
    await dom.cleanup();
  });
  afterAll(() => dom.restore());

  test("1-click Create GitHub Webhook creates Hub source, binds config, and displays one-time HMAC secret", async () => {
    const calls: { method: string; input: unknown }[] = [];
    let currentConfig = { ...baseConfig };

    renderState({
      callSystem: (async (method: string, input: unknown) => {
        calls.push({ method, input });
        if (method === "hub.webhooks.create") {
          return { source: existingGithubWebhook, secret: "whsec_github_once_123" };
        }
        if (method === "integrations.github.set") {
          const { config } = input as { config: Partial<GithubIntegrationConfig> };
          currentConfig = { ...currentConfig, ...config };
          return {
            config: currentConfig,
            status: { ...baseStatus, enabled: currentConfig.enabled, configured: true, hubWebhookUrl: existingGithubWebhook.webhookUrl },
          };
        }
        throw new Error(`unexpected ${method}`);
      }) as unknown as HelmState["callSystem"],
    });

    const view = await dom.mount(
      <GithubIntegrationPanel initial={{ config: baseConfig, status: baseStatus }} initialWebhooks={[]} />,
    );

    await click(button(view.container, "Create GitHub Webhook on Helm Hub"));
    await act(async () => {
      await Promise.resolve();
    });

    expect(calls[0]).toEqual({
      method: "hub.webhooks.create",
      input: { kind: "github", name: "GitHub PRs", scope: "shared", generateSecret: true },
    });
    expect(calls[1]).toEqual({
      method: "integrations.github.set",
      input: { config: { enabled: true, hubWebhookSlug: "github-prs" } },
    });
    expect(view.container.textContent).toContain("https://hub.example.com/webhooks/github-prs");
    expect(view.container.textContent).toContain("whsec_github_once_123");
    expect(view.container.querySelector('[aria-label="One-time webhook secret"]')).not.toBeNull();
  });

  test("persists behavior toggles, ignored logins, and fallback API polling (save, test, poll)", async () => {
    const calls: { method: string; input: unknown }[] = [];
    let snapshot: GithubIntegrationSnapshot = {
      config: { ...baseConfig, enabled: true },
      status: { ...baseStatus, enabled: true, configured: true },
    };

    renderState({
      callSystem: (async (method: string, input: unknown) => {
        calls.push({ method, input });
        if (method === "integrations.github.set") {
          const { config, pat } = input as { config: Partial<GithubIntegrationConfig>; pat?: string | null };
          snapshot = {
            config: {
              ...snapshot.config,
              ...config,
              ...(pat ? { tokenRef: "secret:github_pat" } : pat === null ? { tokenRef: undefined } : {}),
            },
            status: {
              ...snapshot.status,
              authSource: pat ? "pat" : snapshot.status.authSource,
            },
          };
          return snapshot;
        }
        if (method === "integrations.github.test") {
          return { ok: true, authSource: "pat", login: "octocat" };
        }
        if (method === "integrations.github.poll") {
          return { checked: 4, delivered: 2, status: { ...snapshot.status, watchedPrCount: 4 } };
        }
        throw new Error(`unexpected ${method}`);
      }) as unknown as HelmState["callSystem"],
    });

    const view = await dom.mount(
      <GithubIntegrationPanel initial={snapshot} initialWebhooks={[existingGithubWebhook]} defaultShowPolling />,
    );

    // Toggle auto-ship off
    const autoShip = view.container.querySelector<HTMLInputElement>('input[name="github-auto-ship"]')!;
    await click(autoShip);
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.at(-1)).toEqual({
      method: "integrations.github.set",
      input: { config: { autoShipOnMerge: false } },
    });

    // Update ignored logins
    await type(field(view.container, "Ignored logins"), "dependabot[bot], codex[bot]");
    await click(button(view.container, "Save logins"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.at(-1)).toEqual({
      method: "integrations.github.set",
      input: { config: { ignoreLogins: ["dependabot[bot]", "codex[bot]"] } },
    });

    // Save PAT + interval in fallback polling
    await type(field(view.container, "Poll interval seconds"), "90");
    await type(field(view.container, "GitHub personal access token"), "ghp_secret_test");
    await click(button(view.container, "Save polling"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.at(-1)).toEqual({
      method: "integrations.github.set",
      input: { config: { pollIntervalSec: 90 }, pat: "ghp_secret_test" },
    });

    // Test connection shows @login + auth source
    await click(button(view.container, "Test connection"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.container.querySelector('[aria-label="GitHub connection test result"]')?.textContent).toContain("@octocat");
    expect(view.container.querySelector('[aria-label="GitHub connection test result"]')?.textContent).toContain("PAT");

    // Poll now triggers integrations.github.poll
    await click(button(view.container, "Poll now"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.at(-1)).toEqual({ method: "integrations.github.poll", input: {} });
  });
});

describe("ConnectorForm GitHub webhook URL fix", () => {
  test("displays /api/webhooks/github (not /api/events/github) and recommends Helm Hub /webhooks/<slug>", () => {
    renderState({ origin: "http://127.0.0.1:4242" });
    const connector = {
      id: newId("connector"),
      kind: "github",
      name: "GitHub",
      enabled: true,
      status: "connected",
      config: {},
      createdAt: "2026-12-26T00:00:00.000Z",
      updatedAt: "2026-12-26T00:00:00.000Z",
    } as unknown as ConnectorConfig;

    const html = renderToStaticMarkup(<ConnectorEditor connector={connector} close={() => {}} />);
    expect(html).toContain("http://127.0.0.1:4242/api/webhooks/github");
    expect(html).not.toContain("/api/events/github");
    expect(html).toContain("/webhooks/&lt;slug&gt;");
  });
});
