import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  GithubIntegrationConfig,
  GithubIntegrationStatus,
  newId,
  type ConnectorConfig,
  type HubWebhook,
} from "@helm/protocol";
import { ConnectorEditor } from "../components/ConnectorForm";
import {
  buildGithubPollingPatch,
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

const githubWebhook = { id: newId("hubWebhook"), name: "GitHub PRs", kind: "github", url: "https://hub.example.com/webhooks/x", enabled: true, defaultTopic: "", createdAt: "2026-12-26T08:00:00.000Z", updatedAt: "2026-12-26T08:00:00.000Z" } as HubWebhook;

describe("GithubIntegrationPanel pure helpers", () => {
  test("parseIgnoreLogins & formatIgnoreLogins normalize and deduplicate logins", () => {
    expect(parseIgnoreLogins(" dependabot[bot], renovate[bot], Dependabot[bot]\n , github-actions[bot] ")).toEqual([
      "dependabot[bot]",
      "renovate[bot]",
      "github-actions[bot]",
    ]);
    expect(formatIgnoreLogins(["dependabot[bot]", "renovate[bot]"])).toBe("dependabot[bot], renovate[bot]");
  });

  test("githubStatusBadge summarizes webhook, polling, disabled, and error states", () => {
    expect(githubStatusBadge({ config: baseConfig, status: baseStatus })).toEqual({ label: "Not configured", tone: "quiet" });
    expect(githubStatusBadge({ config: { ...baseConfig, enabled: true }, status: baseStatus }, [githubWebhook])).toEqual({
      label: "Hub webhook",
      tone: "ok",
    });
    expect(githubStatusBadge({ config: { ...baseConfig, enabled: true }, status: baseStatus }, [{ ...githubWebhook, enabled: false }, { ...githubWebhook, kind: "slack" }]).label).toBe("Enabled");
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
  test("shows what it does and what it watches", () => {
    const html = renderToStaticMarkup(<GithubIntegrationPanel initial={{ config: baseConfig, status: { ...baseStatus, watchedPrCount: 3 } }} />);
    for (const text of ["Enable GitHub PR watching", "Wake agent on PR comments &amp; reviews", "Auto-ship linked task on PR merge", "Wake agent on PR merge", "Fallback API Polling", "3 watched PRs", "application/json"]) expect(html).toContain(text);
    expect(html).toMatch(/aria-expanded="false"[^>]*>.*Fallback API Polling/);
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
        if (method === "hub.webhooks.list") { calls.pop(); return { webhooks: [] }; }
        throw new Error(`unexpected ${method}`);
      }) as unknown as HelmState["callSystem"],
    });

    const view = await dom.mount(
      <GithubIntegrationPanel initial={snapshot} defaultShowPolling />,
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
  test("displays /api/webhooks/github (not /api/events/github) and recommends a webhook on Helm Hub", () => {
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
    expect(html).toContain("Settings › Integrations › Webhooks");
  });
});
