import { describe, expect, test } from "bun:test";
import {
  DaemonSystemMethods,
  DEFAULT_GITHUB_TOKEN_REF,
  GITHUB_INTEGRATION_SETTING_KEY,
  GithubIntegrationConfig,
  GithubIntegrationConfigPatch,
  GithubIntegrationStatus,
  HelmStreamEvent,
  HubWebhookSource,
  HubWebhookSourceCreateInput,
  HubWebhookSourceId,
  HubWebhookSourceKind,
  HubWebhookSourceUpdateInput,
  isIdOf,
  mergeGithubIntegrationConfig,
  newId,
  parseGithubPrRef,
  parseRpcParams,
  streamTopicOf,
  ThreadLink,
  ThreadLinkAttachInput,
  ThreadLinkId,
  ThreadLinkKind,
  ThreadLinkListInput,
  ThreadLinkRemovedEvent,
  ThreadLinkUpdatedEvent,
  ThreadLinkUpdateInput,
  WELL_KNOWN_THREAD_LINK_KINDS,
} from "../index";

const NOW = "2026-12-26T12:00:00.000Z";

describe("ThreadLink protocol contract", () => {
  test("ids use lnk_ and whs_ prefixes", () => {
    const lnk = newId("threadLink");
    const whs = newId("hubWebhookSource");
    expect(lnk.startsWith("lnk_")).toBe(true);
    expect(whs.startsWith("whs_")).toBe(true);
    expect(ThreadLinkId.safeParse(lnk).success).toBe(true);
    expect(HubWebhookSourceId.safeParse(whs).success).toBe(true);
    expect(isIdOf("threadLink", lnk)).toBe(true);
    expect(isIdOf("hubWebhookSource", whs)).toBe(true);
    expect(ThreadLinkId.safeParse(whs).success).toBe(false);
    expect(HubWebhookSourceId.safeParse(lnk).success).toBe(false);
  });

  test("ThreadLinkKind accepts well-known kinds and custom snake_case / colon / dash kinds", () => {
    for (const k of WELL_KNOWN_THREAD_LINK_KINDS) {
      expect(ThreadLinkKind.parse(k)).toBe(k);
    }
    for (const custom of ["linear_issue", "pagerduty:incident", "jira-ticket", "crm_deal_2", "a"]) {
      expect(ThreadLinkKind.parse(custom)).toBe(custom);
    }
    for (const invalid of ["", "GitHub_PR", "_leading", "-dash", "has space", "a".repeat(65), "foo/bar"]) {
      expect(ThreadLinkKind.safeParse(invalid).success).toBe(false);
    }
  });

  test("ThreadLink, attach/update/list inputs, and parseGithubPrRef", () => {
    const link = ThreadLink.parse({
      id: newId("threadLink"),
      threadId: newId("thread"),
      kind: "github_pr",
      externalId: "acme/api#5307",
      url: "https://github.com/acme/api/pull/5307",
      title: "Fix webhooks",
      status: "open",
      meta: { repo: "acme/api", number: 5307, ciStatus: "passed" },
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(link.watchEnabled).toBe(true);
    expect(link.createdBy).toBe("owner");
    expect(link.removedAt).toBeUndefined();

    expect(ThreadLinkAttachInput.parse({ threadId: link.threadId, kind: "linear_issue", externalId: "ENG-42" })).toEqual({
      threadId: link.threadId,
      kind: "linear_issue",
      externalId: "ENG-42",
    });
    expect(ThreadLinkUpdateInput.safeParse({ id: link.id }).success).toBe(false);
    expect(ThreadLinkUpdateInput.parse({ id: link.id, status: null, watchEnabled: false })).toMatchObject({
      id: link.id,
      status: null,
      watchEnabled: false,
    });
    expect(ThreadLinkListInput.parse({})).toEqual({ includeRemoved: false, limit: 200 });

    expect(parseGithubPrRef("https://github.com/Acme/Api/pull/5307/files#diff-1")).toEqual({
      repo: "Acme/Api",
      owner: "Acme",
      name: "Api",
      number: 5307,
      externalId: "Acme/Api#5307",
      url: "https://github.com/Acme/Api/pull/5307",
    });
    expect(parseGithubPrRef("acme/api#42")).toEqual({
      repo: "acme/api",
      owner: "acme",
      name: "api",
      number: 42,
      externalId: "acme/api#42",
      url: "https://github.com/acme/api/pull/42",
    });
    expect(parseGithubPrRef("https://github.com/acme/api/issues/42")).toBeUndefined();
    expect(parseGithubPrRef("acme/api#0")).toBeUndefined();
  });

  test("threads.links.* RPCs and stream events", () => {
    const threadId = newId("thread");
    const linkId = newId("threadLink");
    expect(parseRpcParams("threads.links.list", undefined)).toEqual({ includeRemoved: false, limit: 200 });
    expect(parseRpcParams("threads.links.attach", { threadId, kind: "url", externalId: "https://example.com" })).toMatchObject({
      threadId,
      kind: "url",
    });
    expect(parseRpcParams("threads.links.update", { id: linkId, title: "Docs" })).toEqual({ id: linkId, title: "Docs" });
    expect(parseRpcParams("threads.links.remove", { id: linkId })).toEqual({ id: linkId });

    const link = ThreadLink.parse({
      id: linkId,
      threadId,
      kind: "webhook",
      externalId: "stripe-alerts",
      createdAt: NOW,
      updatedAt: NOW,
    });
    const updatedRaw = { type: "thread.link.updated" as const, link };
    expect(ThreadLinkUpdatedEvent.parse(updatedRaw)).toEqual(updatedRaw);
    const updated = HelmStreamEvent.parse(updatedRaw);
    expect(updated.type).toBe("thread.link.updated");
    expect(streamTopicOf(updated)).toBe("thread");

    const removedRaw = { type: "thread.link.removed" as const, linkId, threadId };
    expect(ThreadLinkRemovedEvent.parse(removedRaw)).toEqual(removedRaw);
    const removed = HelmStreamEvent.parse(removedRaw);
    expect(removed.type).toBe("thread.link.removed");
    expect(streamTopicOf(removed)).toBe("thread");
  });
});

describe("GitHub integration protocol contract", () => {
  test("config defaults, patch merge, status, and DaemonSystemMethods", () => {
    expect(GITHUB_INTEGRATION_SETTING_KEY).toBe("integration.github");
    expect(DEFAULT_GITHUB_TOKEN_REF).toBe("secret:github_pat");

    const cfg = GithubIntegrationConfig.parse({});
    expect(cfg).toEqual({
      enabled: false,
      authMode: "auto",
      pollIntervalSec: 45,
      autoWake: true,
      autoShipOnMerge: true,
      wakeOnMerge: true,
      watchIssueComments: true,
      watchReviewComments: true,
      watchReviews: true,
      ignoreLogins: [],
      ignoreSelf: true,
    });

    const patched = mergeGithubIntegrationConfig(
      cfg,
      GithubIntegrationConfigPatch.parse({
        enabled: true,
        authMode: "pat",
        tokenRef: "secret:github_pat",
        hubWebhookSlug: "github-org",
        ignoreLogins: ["dependabot[bot]"],
      }),
    );
    expect(patched.hubWebhookSlug).toBe("github-org");
    expect(patched.ignoreLogins).toEqual(["dependabot[bot]"]);
    const cleared = mergeGithubIntegrationConfig(patched, { hubWebhookSlug: null, tokenRef: null });
    expect(cleared.hubWebhookSlug).toBeUndefined();
    expect(cleared.tokenRef).toBeUndefined();

    const status = GithubIntegrationStatus.parse({ configured: true, enabled: true, authSource: "gh", login: "octocat", watchedPrCount: 3 });
    expect(status.authSource).toBe("gh");

    expect(DaemonSystemMethods["integrations.github.get"].input.parse(undefined)).toEqual({ refresh: false });
    expect(DaemonSystemMethods["integrations.github.set"].input.parse({ config: { enabled: true }, pat: "ghp_123" })).toEqual({
      config: { enabled: true },
      pat: "ghp_123",
    });
    expect(DaemonSystemMethods["integrations.github.test"].input.parse(undefined)).toEqual({});
    expect(DaemonSystemMethods["integrations.github.poll"].input.parse(undefined)).toEqual({});
    expect(DaemonSystemMethods["integrations.github.poll"].output.parse({ checked: 2, delivered: 1 })).toEqual({
      checked: 2,
      delivered: 1,
    });
  });
});

describe("HubWebhookSource protocol contract", () => {
  test("source schema, create/update inputs, and hub.webhooks.* DaemonSystemMethods", () => {
    expect(HubWebhookSourceKind.options).toEqual(["github", "slack", "generic"]);
    const id = newId("hubWebhookSource");
    const source = HubWebhookSource.parse({
      id,
      slug: "github-main",
      name: "GitHub Main",
      kind: "github",
      scope: "shared",
      userId: null,
      hasSecret: true,
      signatureHeader: null,
      defaultTopic: "github",
      linkKind: "github_pr",
      externalIdPath: null,
      enabled: true,
      webhookUrl: "https://hub.example.com/webhooks/github-main",
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(source.hasSecret).toBe(true);
    expect(source.kind).toBe("github");

    expect(HubWebhookSourceCreateInput.parse({ name: "Linear", kind: "generic", linkKind: "linear_issue", externalIdPath: "data.identifier" }))
      .toMatchObject({ name: "Linear", kind: "generic", scope: "personal", enabled: true });
    expect(HubWebhookSourceCreateInput.safeParse({ name: "Bad", slug: "Bad Slug", kind: "generic" }).success).toBe(false);
    expect(HubWebhookSourceUpdateInput.safeParse({ id }).success).toBe(false);
    expect(HubWebhookSourceUpdateInput.parse({ id, enabled: false, secret: null })).toEqual({ id, enabled: false, secret: null });

    expect(DaemonSystemMethods["hub.webhooks.list"].output.parse({ sources: [source] }).sources).toHaveLength(1);
    expect(DaemonSystemMethods["hub.webhooks.create"].output.parse({ source, secret: "whsec_once" }).secret).toBe("whsec_once");
    expect(DaemonSystemMethods["hub.webhooks.update"].output.parse({ source }).source.id).toBe(id);
    expect(DaemonSystemMethods["hub.webhooks.delete"].input.parse({ id })).toEqual({ id });
    expect(DaemonSystemMethods["hub.webhooks.delete"].output.parse({ deleted: true })).toEqual({ deleted: true });
  });
});
