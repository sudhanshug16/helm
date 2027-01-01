import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppId, AppVersionId, HubAppId, PageId, RpcResponse } from "@helm/protocol";
import { handleRpc } from "../rpc/daemon-rpc";
import { HelmDaemon } from "../server";

const daemons: HelmDaemon[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDaemon(): HelmDaemon {
  const dataDir = mkdtempSync(join(tmpdir(), "helm-apps-rpc-"));
  dirs.push(dataDir);
  const d = new HelmDaemon({
    config: { dataDir, dbPath: ":memory:" },
  });
  daemons.push(d);
  return d;
}

async function rpc(d: HelmDaemon, method: string, params: unknown = {}): Promise<RpcResponse> {
  return handleRpc(d, { id: "req_1", method, params }, { local: true });
}

describe("Unified apps.* and company.* RPCs", () => {
  test("store RPCs create, edit, inspect history, undo, goBack, bindSlot, keep, check, and delete", async () => {
    const d = makeDaemon();

    const created = await rpc(d, "apps.create", { name: "Orders", icon: "box", description: "Daily orders" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { summary, doc, version } = created.result as {
      summary: { id: AppId; name: string; pageCount: number };
      doc: { id: AppId; homePageId: PageId; revision: number; name: string };
      version: { id: AppVersionId };
    };
    expect(summary.name).toBe("Orders");
    expect(summary.pageCount).toBe(1);

    const listed = await rpc(d, "apps.list", {});
    expect(listed.ok).toBe(true);
    expect((listed.ok && (listed.result as { items: unknown[] }).items) || []).toHaveLength(1);

    const edited = await rpc(d, "apps.edit", {
      appId: doc.id,
      baseRevision: doc.revision,
      ops: [
        { op: "setApp", name: "Orders Board" },
        {
          op: "addComponent",
          pageId: doc.homePageId,
          componentId: "cmp_head1",
          component: { type: "widget", kind: "heading", label: "Title", text: "Today's orders" },
        },
      ],
    });
    expect(edited.ok).toBe(true);
    if (!edited.ok) return;
    const editRes = edited.result as { ok: true; doc: { name: string; revision: number }; version: { id: AppVersionId; words: string } };
    expect(editRes.ok).toBe(true);
    expect(editRes.doc.name).toBe("Orders Board");
    expect(editRes.version.words.length).toBeGreaterThan(0);

    // Static check works without live execution
    const checked = await rpc(d, "apps.check", { appId: doc.id, live: false });
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect((checked.result as { ok: boolean; liveChecked: boolean }).ok).toBe(true);
      expect((checked.result as { ok: boolean; liveChecked: boolean }).liveChecked).toBe(false);
    }

    // Bind slot
    const bound = await rpc(d, "apps.bindSlot", { appId: doc.id, slot: "erp", connectionId: "con_erp1" });
    expect(bound.ok).toBe(true);
    if (bound.ok) expect((bound.result as { slotBindings: Record<string, string> }).slotBindings).toEqual({ erp: "con_erp1" });

    // Undo and goBack
    const undone = await rpc(d, "apps.undo", { appId: doc.id });
    expect(undone.ok).toBe(true);
    if (undone.ok) expect((undone.result as { doc: { name: string } }).doc.name).toBe("Orders");

    const back = await rpc(d, "apps.goBack", { appId: doc.id, versionId: editRes.version.id });
    expect(back.ok).toBe(true);
    if (back.ok) expect((back.result as { doc: { name: string } }).doc.name).toBe("Orders Board");

    // History & version lookup
    const hist = await rpc(d, "apps.history", { appId: doc.id });
    expect(hist.ok).toBe(true);
    if (hist.ok) expect((hist.result as { items: unknown[] }).items).toHaveLength(4);

    const ver = await rpc(d, "apps.version", { appId: doc.id, versionId: version.id });
    expect(ver.ok).toBe(true);
    if (ver.ok) expect((ver.result as { doc: { name: string } }).doc.name).toBe("Orders");

    // Keep as app (from a chat view doc)
    const fetched = await rpc(d, "apps.get", { appId: doc.id });
    expect(fetched.ok).toBe(true);
    if (!fetched.ok) return;
    const kept = await rpc(d, "apps.keep", { name: "Kept Copy", doc: (fetched.result as { doc: unknown }).doc });
    expect(kept.ok).toBe(true);
    if (kept.ok) expect((kept.result as { summary: { id: AppId; name: string } }).summary.id).not.toBe(doc.id);

    // Delete
    const del = await rpc(d, "apps.delete", { appId: doc.id });
    expect(del.ok).toBe(true);
    if (del.ok) expect((del.result as { deleted: boolean }).deleted).toBe(true);
  });

  test("unimplemented A4 RPCs validate input and answer with plain unavailable errors, while A3 RPCs handle offline/unconnected cleanly", async () => {
    const d = makeDaemon();
    const created = await rpc(d, "apps.create", { name: "Stub Check" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { doc } = created.result as { doc: { id: AppId; homePageId: PageId } };

    const a4StubCalls: [string, unknown][] = [
      ["apps.page", { appId: doc.id, pageId: doc.homePageId }],
      ["apps.action", { appId: doc.id, actionKey: "run", requestId: "req_once_1" }],
      ["apps.autoPage", { connection: "erp", resource: "order", kind: "list" }],
      ["apps.promoteAutoPage", { appId: doc.id, connection: "erp", resource: "order", kind: "list" }],
      ["apps.check", { appId: doc.id, live: true }],
      ["apps.connections", { appId: doc.id }],
      ["apps.recordHistory", { connection: "erp", resource: "order", recordId: "42" }],
      ["apps.recordComments", { connection: "erp", resource: "order", recordId: "42" }],
      ["apps.flagIssue", { appId: doc.id, title: "Slow table" }],
    ];

    for (const [method, params] of a4StubCalls) {
      const res = await rpc(d, method, params);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("unavailable");
        expect(res.error.message).toContain("not available yet");
      }
    }

    // A3 RPCs: offline/unconnected works cleanly for status & updateCheck, and gives plain Hub messages for Hub actions
    const status = await rpc(d, "company.setup.status", {});
    expect(status.ok).toBe(true);
    if (status.ok) expect((status.result as { connected: boolean }).connected).toBe(false);

    const check = await rpc(d, "apps.updateCheck", {});
    expect(check.ok).toBe(true);
    if (check.ok) expect(check.result).toEqual({ checked: 0, updated: [], conflicts: [] });

    const hubRequired: [string, unknown][] = [
      ["apps.catalogue", {}],
      ["apps.install", { hubAppId: "hub_orders1" as HubAppId }],
      ["apps.share", { appId: doc.id, audience: "everybody" }],
      ["company.setup.sync", {}],
      ["company.setup.releases", {}],
      ["company.approvals.list", {}],
      ["company.approvals.decide", { id: "apr_1", approve: true }],
    ];
    for (const [method, params] of hubRequired) {
      const res = await rpc(d, method, params);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("unavailable");
        expect(res.error.message).toContain("company Hub");
      }
    }
  });
});
