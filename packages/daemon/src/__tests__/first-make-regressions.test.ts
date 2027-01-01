import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_SCHEMA_VERSION,
  canonicalAppDoc,
  createBlankApp,
  type AppDoc,
  type AppId,
  type ChatUiId,
  type ComponentId,
  type ItemId,
  type PageId,
  type QueryId,
} from "@helm/protocol";
import { createHubServer } from "../../../hub/src/server";
import { HelmDaemon } from "../server";
import { keepChatUiAsApp, parseMetricDisplay } from "../agents/app-tools";
import { createLaundryMcpServer } from "./fixtures/laundry-mcp";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await Promise.resolve(fn()).catch(() => {});
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function sampleOrdersApp(name = "FreshFold Orders Desk"): AppDoc {
  const appId = "app_testorders01" as AppId;
  const home = "pg_home0001" as PageId;
  const qList = "qry_orders01" as QueryId;
  const tbl = "cmp_tbl0001" as ComponentId;
  return canonicalAppDoc({
    schemaVersion: APP_SCHEMA_VERSION,
    id: appId,
    name,
    description: "Daily intake and delivery queue.",
    revision: 0,
    connections: {
      laundry: { name: "FreshFold Laundry", url: "http://127.0.0.1:9999/mcp", why: "Reads orders" },
    },
    homePageId: home,
    pages: {
      [home]: {
        name: "Orders",
        components: [tbl],
        emptyText: "No orders.",
        errorText: "Could not load orders.",
      },
    },
    components: {
      [tbl]: {
        type: "table",
        title: "Orders",
        query: qList,
        columns: [
          { id: "itm_col0001" as ItemId, field: "order_number", label: "Order" },
          { id: "itm_col0002" as ItemId, field: "status", label: "Status", format: "badge" },
        ],
        emptyText: "No orders.",
        errorText: "Could not load orders.",
      },
    },
    queries: {
      [qList]: {
        kind: "list",
        pageId: home,
        connection: "laundry",
        resource: "orders",
        pageSize: 15,
      },
    },
  });
}

async function startJoinedDaemon(opts: {
  hubUrl: string;
  apiKey: string;
  name: string;
}): Promise<HelmDaemon> {
  const dataDir = makeTempDir(`helm-first-make-${opts.name}-`);
  const daemon = new HelmDaemon({
    config: {
      port: 0,
      dataDir,
      dbPath: ":memory:",
      podName: opts.name,
      enablePlaywright: false,
    },
    env: { HOME: dataDir, HELM_DATA_DIR: dataDir },
    coreOptions: { seedDefaults: true },
  });
  cleanups.push(() => daemon.stop());
  await daemon.hubClient.configure({ url: opts.hubUrl, enabled: true }, opts.apiKey);
  return daemon;
}

describe("xd/first-make regressions", () => {
  test("Finding #3: Tell the owner reaches Hub issues, appears in owner's Helm, resolves back to Hub, and reports waiting/no_hub honestly", async () => {
    const hubDir = makeTempDir("helm-hub-issues-");
    const hub = createHubServer({ dataDir: hubDir, env: {}, log: () => {} });
    hub.listen(0);
    const hubUrl = hub.ctx.publicUrl;
    cleanups.push(() => hub.close());

    // Create Owner Dana (editor) and Employee Sam (person) via invite accept
    const createUser = async (name: string, email: string, role: "admin" | "editor" | "person") => {
      const res = await fetch(`${hubUrl}/api/admin/users`, {
        method: "POST",
        headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
        body: JSON.stringify({ name, email, role }),
      });
      expect(res.status).toBe(201);
      const { user, invite } = (await res.json()) as { user: { id: string; name: string }; invite: { url: string } };
      const acc = await fetch(`${hubUrl}/api/invites/accept`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: invite.url.split("#")[1], deviceName: `${name} Mac` }),
      });
      expect(acc.ok).toBe(true);
      const { apiKey } = (await acc.json()) as { apiKey: { key: string } };
      return { user, apiKey: apiKey.key };
    };

    const dana = await createUser("Dana Ops", "dana@freshfold.test", "editor");
    const sam = await createUser("Sam Rivera", "sam@freshfold.test", "person");

    const podDana = await startJoinedDaemon({ hubUrl, apiKey: dana.apiKey, name: "dana" });
    const podSam = await startJoinedDaemon({ hubUrl, apiKey: sam.apiKey, name: "sam" });

    // Dana creates & shares an app
    const created = podDana.apps.store.create({ name: "FreshFold Orders Desk", description: "Daily queue", doc: sampleOrdersApp() });
    const shared = await podDana.apps.sync.share({
      appId: created.summary.id,
      name: "FreshFold Orders Desk",
      about: "Daily queue",
      audience: "everybody",
    });
    expect(shared.state).toBe("live");

    // Sam installs the shared app and clicks "Tell the owner"
    const installed = await podSam.apps.sync.install({ hubAppId: shared.hubAppId });
    const flagged = await podSam.apps.runtime.flagIssue({
      appId: installed.summary.id,
      title: "Orders: FreshFold Laundry isn't answering",
      detail: "Column address was renamed.",
      componentId: "cmp_tbl0001" as ComponentId,
    });
    expect(flagged.queuedForHub).toBe(true);
    expect(flagged.hubStatus).toBe("sent");

    // 1. Issue exists on Hub for admin
    const hubIssues = hub.ctx.store.listIssues({ limit: 50 });
    expect(hubIssues).toHaveLength(1);
    expect(hubIssues[0]!.automationId).toBe(shared.hubAppId);

    // 2. Owner Dana (non-admin editor who owns the app) sees Sam's issue in her Helm via Hub!
    const danaSeen = await podDana.hubClient.listHubIssues({ status: "open" });
    expect(danaSeen).toHaveLength(1);
    expect(danaSeen[0]!.id).toBe(flagged.issueId);
    expect(danaSeen[0]!.userName).toBe("Sam Rivera");
    expect(danaSeen[0]!.title).toContain("FreshFold Laundry");

    // 3. Dana resolves the issue from her Helm -> Hub marks it resolved!
    const resolved = await podDana.hubClient.updateHubIssueStatus(flagged.issueId, "resolved");
    expect(resolved?.status).toBe("resolved");
    expect(hub.ctx.store.listIssues({ status: "open", limit: 50 })).toHaveLength(0);

    // 4. When Hub is unreachable, flagIssue honestly reports hubStatus: "waiting" and queues locally
    await hub.close();
    const waitingFlag = await podSam.apps.runtime.flagIssue({
      appId: installed.summary.id,
      title: "Offline report test",
      detail: "Hub was down.",
    });
    expect(waitingFlag.queuedForHub).toBe(true);
    expect(waitingFlag.hubStatus).toBe("waiting");
    const unsynced = podSam.core.issues.listUnsynced();
    expect(unsynced.some((i) => i.id === waitingFlag.issueId)).toBe(true);

    // 5. Daemon with NO Hub configured reports hubStatus: "no_hub"
    const soloDir = makeTempDir("helm-solo-");
    const podSolo = new HelmDaemon({
      config: {
        port: 0,
        dataDir: soloDir,
        dbPath: ":memory:",
        podName: "solo",
        enablePlaywright: false,
      },
      env: { HOME: soloDir, HELM_DATA_DIR: soloDir },
      coreOptions: { seedDefaults: true },
    });
    cleanups.push(() => podSolo.stop());
    const soloApp = podSolo.apps.store.create({ name: "Solo App", doc: createBlankApp({ name: "Solo App" }) });
    const soloFlag = await podSolo.apps.runtime.flagIssue({
      appId: soloApp.summary.id,
      title: "Local problem",
    });
    expect(soloFlag.queuedForHub).toBe(false);
    expect(soloFlag.hubStatus).toBe("no_hub");
  });

  test("Finding #7: Locked company app syncs cleanly without writing duplicate history or 'Everything is up to date.' news, and no-op saveDoc/edit write nothing to history", async () => {
    const hubDir = makeTempDir("helm-hub-noop-");
    const hub = createHubServer({ dataDir: hubDir, env: {}, log: () => {} });
    hub.listen(0);
    const hubUrl = hub.ctx.publicUrl;
    cleanups.push(() => hub.close());

    const mkUser = async (name: string, email: string, role: "admin" | "person") => {
      const res = await fetch(`${hubUrl}/api/admin/users`, {
        method: "POST",
        headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
        body: JSON.stringify({ name, email, role }),
      });
      const { user, invite } = (await res.json()) as { user: { id: string }; invite: { url: string } };
      const acc = await fetch(`${hubUrl}/api/invites/accept`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: invite.url.split("#")[1], deviceName: `${name} Mac` }),
      });
      const { apiKey } = (await acc.json()) as { apiKey: { key: string } };
      return { user, apiKey: apiKey.key };
    };
    const admin = await mkUser("Dana", "dana@noop.test", "admin");
    const emp = await mkUser("Sam", "sam@noop.test", "person");

    const podAdmin = await startJoinedDaemon({ hubUrl, apiKey: admin.apiKey, name: "admin-noop" });
    const podEmp = await startJoinedDaemon({ hubUrl, apiKey: emp.apiKey, name: "emp-noop" });

    // Share app & put it in company setup with locked: ["connections"]
    const created = podAdmin.apps.store.create({ name: "Orders Desk", description: "Daily queue", doc: sampleOrdersApp("Orders Desk") });
    const shared = await podAdmin.apps.sync.share({
      appId: created.summary.id,
      name: "Orders Desk",
      about: "Daily queue",
      audience: "everybody",
    });
    const putSetup = await fetch(`${hubUrl}/api/setup`, {
      method: "PUT",
      headers: { authorization: `Bearer ${admin.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        words: "Initial setup with locked connections",
        confirmRemovals: true,
        items: [
          {
            kind: "app",
            id: shared.hubAppId,
            label: "Orders Desk",
            who: "everybody",
            must: true,
            locked: ["connections"],
            data: { hubAppId: shared.hubAppId, release: shared.release },
          },
        ],
      }),
    });
    expect(putSetup.status).toBe(200);

    // Employee syncs 3 times in a row!
    await podEmp.apps.sync.setupSync({});
    const appsAfter1 = podEmp.apps.store.list();
    expect(appsAfter1).toHaveLength(1);
    const empAppId = appsAfter1[0]!.id;
    expect(appsAfter1[0]!.hasNews).toBe(false);
    expect(appsAfter1[0]!.news).toBeNull();
    expect(podEmp.apps.store.history(empAppId)).toHaveLength(1);

    await podEmp.apps.sync.setupSync({});
    await podEmp.apps.sync.updateCheck({ appId: empAppId });
    await podEmp.apps.sync.setupSync({});

    const after3 = podEmp.apps.store.get(empAppId);
    expect(after3.summary.hasNews).toBe(false);
    expect(after3.summary.news).toBeNull();
    expect(podEmp.apps.store.history(empAppId)).toHaveLength(1);

    // No-op saveDoc & no-op edit must also write zero new history versions
    const noopSave = podEmp.apps.store.saveDoc({ appId: empAppId, doc: after3.doc, by: "me", words: "Nothing changed" });
    expect(noopSave.ok).toBe(true);
    expect(podEmp.apps.store.history(empAppId)).toHaveLength(1);

    const noopEdit = podEmp.apps.store.edit({
      appId: empAppId,
      baseRevision: after3.doc.revision,
      ops: [{ op: "setApp", name: after3.doc.name }],
      by: "me",
      words: "Same name",
    });
    expect(noopEdit.ok).toBe(true);
    expect(podEmp.apps.store.history(empAppId)).toHaveLength(1);
  });

  test("Finding #16 + Live keep: view from read-only tool becomes LIVE app with same tool/args & $218.50 intact; static view has honest snapshotAt and no 'Kept view' title", async () => {
    const laundry = createLaundryMcpServer({ orderCount: 12 });
    const laundryUrl = laundry.listen();
    cleanups.push(() => laundry.close());

    const dataDir = makeTempDir("helm-keep-live-");
    const daemon = new HelmDaemon({
      config: {
        port: 0,
        dataDir,
        dbPath: ":memory:",
        podName: "keep-live",
        enablePlaywright: false,
      },
      env: { HOME: dataDir, HELM_DATA_DIR: dataDir },
      coreOptions: { seedDefaults: true },
    });
    cleanups.push(() => daemon.stop());

    daemon.mcpClients.register({
      id: "freshfold",
      name: "FreshFold Laundry",
      transport: "http",
      url: laundryUrl,
      enabled: true,
    });
    await daemon.mcpClients.discoverTools("freshfold");

    // 1. Live view: tool call (records_query) followed by helm_show in same thread -> Keep as app stays LIVE!
    const thread = daemon.core.createThread({ title: "Rush check" });
    const ctx = {
      threadId: thread.id,
      requester: { type: "owner" as const, id: "owner", name: "Maya" },
    };

    const mcpRes = await daemon.tools.invoke(
      "mcp_call",
      {
        server: "freshfold",
        tool: "records_query",
        arguments: {
          resource: "orders",
          filters: [{ field: "priority", op: "eq", value: "rush" }],
          pageSize: 10,
        },
      },
      ctx,
    );
    expect(mcpRes.status).toBe("ok");

    const shown = await daemon.tools.invoke(
      "helm_show",
      {
        title: "Today's Late Rush Orders",
        fallback: "5 rush orders totaling $218.50.",
        kind: "blocks",
        blocks: [
          { type: "header", title: "Today's Late Rush Orders", subtitle: "Orders flagged rush or past pickup target" },
          {
            type: "metrics",
            items: [
              { label: "Late rush orders", value: 5 },
              { label: "Total value", value: "$218.50" },
              { label: "Zones affected", value: 3 },
            ],
          },
          {
            type: "table",
            columns: [
              { key: "order_number", label: "Order" },
              { key: "status", label: "Status", kind: "badge" },
              { key: "priority", label: "Priority", kind: "badge" },
            ],
            rows: [{ order_number: "LD-100001", status: "washing", priority: "rush" }],
          },
        ],
      },
      ctx,
    );
    expect(shown.status).toBe("ok");
    const uiId = /^shown as (ui_[A-Za-z0-9]+)/.exec(String((shown as { output: unknown }).output))?.[1] as ChatUiId;
    expect(uiId).toBeTruthy();

    const kept = keepChatUiAsApp(
      { core: daemon.core, apps: daemon.apps, attachments: daemon.attachments, mcpClients: daemon.mcpClients },
      { chatUiId: uiId },
    );
    expect(kept.isSnapshot).toBe(false);
    // Description comes from header subtitle, NOT "Kept from chat view ..."
    expect(kept.doc.description).toBe("Orders flagged rush or past pickup target");
    // Has a live query backed by freshfold orders with priority=rush filter!
    const queries = Object.values(kept.doc.queries);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({
      kind: "list",
      connection: "freshfold",
      resource: "orders",
      filters: [expect.objectContaining({ field: "priority", op: "eq", value: { const: "rush" } })],
    });
    // Has a real table component (NOT a frozen code card titled "Kept view")!
    const comps = Object.values(kept.doc.components);
    expect(comps.some((c) => c.type === "table")).toBe(true);
    expect(comps.some((c) => c.type === "code")).toBe(false);
    // Preserves $218.50 currency prefix and 2 decimals!
    const moneyStat = comps.find((c) => c.type === "widget" && c.kind === "stat" && c.label === "Total value");
    expect(moneyStat).toMatchObject({ value: 218.5, prefix: "$", decimals: 2 });

    // Loading the kept app page executes LIVE against FreshFold MCP!
    const page = await daemon.apps.runtime.page({ appId: kept.summary.id, pageId: kept.doc.homePageId, fresh: true });
    const qid = Object.keys(kept.doc.queries)[0]!;
    expect(page.sources[qid]?.status).toBe("ok");
    expect((page.sources[qid]?.rows?.length ?? 0)).toBeGreaterThan(0);

    // 2. Non-live static view (no tool provenance) -> honest snapshotAt, NO "Kept view" title, $218.50 preserved
    const thread2 = daemon.core.createThread({ title: "Manual table" });
    const staticUi = daemon.core.createChatUi({
      threadId: thread2.id,
      title: "Ad-hoc Budget",
      fallback: "Manual estimate of $218.50.",
      kind: "blocks",
      payload: {
        blocks: [
          { type: "metrics", items: [{ label: "Total value", value: "$218.50" }] },
          {
            type: "table",
            rowIdKey: "item",
            columns: [{ key: "item", label: "Item" }, { key: "cost", label: "Cost" }],
            rows: [{ item: "Detergent", cost: "$218.50" }],
          },
        ],
      },
    });
    const keptStatic = keepChatUiAsApp(
      { core: daemon.core, apps: daemon.apps, attachments: daemon.attachments, mcpClients: daemon.mcpClients },
      { chatUiId: staticUi.id },
    );
    expect(keptStatic.isSnapshot).toBe(true);
    const codePart = Object.values(keptStatic.doc.components).find((c) => c.type === "code");
    expect(codePart?.type).toBe("code");
    if (codePart?.type === "code") {
      expect(codePart.title).toBeUndefined();
      expect(codePart.snapshotAt).toBe(staticUi.createdAt);
      expect(codePart.height).toBeLessThan(180);
    }
    expect(parseMetricDisplay("$218.50")).toEqual({ value: 218.5, prefix: "$", decimals: 2 });
    expect(parseMetricDisplay("98.4%")).toEqual({ value: 98.4, decimals: 1, unit: "%" });
    expect(parseMetricDisplay("All clear")).toEqual({ text: "All clear" });
  });
});
