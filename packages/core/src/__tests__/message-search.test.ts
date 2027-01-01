import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAIN_AGENT_ID, type ChatUiId, type ThreadId } from "@helm/protocol";
import { HelmCore, LATEST_SCHEMA_VERSION, MIGRATIONS } from "../index";

describe("clean message search index", () => {
  test("strips XML context blocks and Markdown marks from both index and snippets, and indexes UI fallbacks", () => {
    const core = new HelmCore({ seedDefaults: true });
    try {
      const th = core.createThread({ title: "Billing review" });
      core.replyToThread(th.id, {
        authorType: "owner",
        authorId: "owner",
        content: [
          "Please check **[INV-1042](https://billing.test/1042)** and `stripe_webhook`.",
          "",
          "<helm_point_context>",
          "Pointed at: SecretScreenOnlyToken",
          "URL: https://internal.secret/page",
          "</helm_point_context>",
        ].join("\n"),
      });

      // Searching for XML tag or screen-context-only word must NOT match!
      expect(core.searchThreads({ query: "helm_point_context" }).items).toEqual([]);
      expect(core.searchThreads({ query: "SecretScreenOnlyToken" }).items).toEqual([]);

      // Searching for clean body words matches and produces a mark-free snippet
      const hits = core.searchThreads({ query: "INV-1042 stripe_webhook" }).items;
      expect(hits).toHaveLength(1);
      expect(hits[0]!.threadId).toBe(th.id);
      expect(hits[0]!.snippet).toBe("Please check INV-1042 and stripe_webhook.");
      expect(hits[0]!.snippet).not.toContain("**");
      expect(hits[0]!.snippet).not.toContain("https://billing.test");
      expect(hits[0]!.snippet).not.toContain("<helm_point_context>");

      // Inline UI fallback text is searchable too
      const uiId = "ui_01J00000000000000000000099" as ChatUiId;
      const agentMsg = core.replyToThread(th.id, {
        authorType: "agent",
        authorId: DEFAULT_MAIN_AGENT_ID,
        content: "Here is the breakdown.",
        toolCalls: [{ id: "tc_ui", tool: "helm_show", input: {}, status: "succeeded", output: `shown as ${uiId}` }],
        order: [{ text: 22 }, { tool: "tc_ui" }],
      });
      core.createChatUi({
        id: uiId,
        threadId: th.id,
        toolCallId: "tc_ui",
        title: "Quarterly Margin",
        fallback: "| Region | **Margin** |\n|---|---|\n| EMEA | `42.5%` |",
        kind: "blocks",
        payload: { blocks: [{ type: "markdown", content: "EMEA 42.5%" }] },
      });

      const uiHits = core.searchThreads({ query: "EMEA Margin" }).items;
      expect(uiHits).toHaveLength(1);
      expect(uiHits[0]!.messageId).toBe(agentMsg.id);
      expect(uiHits[0]!.snippet).toContain("EMEA");
      expect(uiHits[0]!.snippet).not.toContain("**");
      expect(uiHits[0]!.snippet).not.toContain("`");
    } finally {
      core.close();
    }
  });

  test("indexes messages replicated from a remote pod via applyRemoteOps", () => {
    const a = new HelmCore({ seedDefaults: true });
    const b = new HelmCore();
    try {
      const th = a.createThread({ title: "Mesh search" });
      a.replyToThread(th.id, {
        authorType: "owner",
        authorId: "owner",
        content: "Deploy **zirconia** service\n\n<helm_view_context>\nViewing: HiddenPane\n</helm_view_context>",
      });
      expect(b.applyRemoteOps(a.exportOpsSince({})).rejected).toEqual([]);
      expect(b.searchThreads({ query: "zirconia" }).items.map((h) => h.threadId)).toEqual([th.id]);
      expect(b.searchThreads({ query: "HiddenPane" }).items).toEqual([]);
    } finally {
      a.close();
      b.close();
    }
  });

  test("rebuilds the search index once quickly for 60,000 pre-existing messages on upgrade", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-search-60k-"));
    const dbPath = join(dir, "helm.db");
    try {
      // Build a schema-v22 database populated with 60,000 stored messages.
      const raw = new Database(dbPath, { create: true });
      raw.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF;");
      for (const m of MIGRATIONS) {
        if (m.version > 22) break;
        raw.exec(m.sql);
        raw.exec(`PRAGMA user_version = ${m.version}`);
      }
      const now = "2027-01-01T00:00:00.000Z";
      const thrId = "thr_01J00000000000000000006000" as ThreadId;
      raw.query(
        `INSERT INTO agent_roles (id, slug, name, description, kind, default_domain, system_instructions, model_config_json, allowed_tools_json, allowed_mcp_servers_json, policy_profile_json, auto_archive_side_chats, is_default_pack, created_at, updated_at)
         VALUES (?, 'helm', 'Helm', '', 'permanent', 'hybrid', 'help', '{"provider":"anthropic","model":"claude"}', '[]', '["*"]', '{}', 0, 0, ?, ?)`,
      ).run(DEFAULT_MAIN_AGENT_ID, now, now);
      raw.query(
        `INSERT INTO threads (id, role_id, title, kind, status, auto_archive_on_task_land, unread_count, created_at, updated_at)
         VALUES (?, ?, 'Archive', 'side_chat', 'active', 0, 0, ?, ?)`,
      ).run(thrId, DEFAULT_MAIN_AGENT_ID, now, now);

      const insertMsg = raw.prepare(
        `INSERT INTO thread_messages (id, thread_id, author_type, author_id, author_name, content, attachments_json, tool_calls_json, created_at)
         VALUES (?, ?, 'owner', 'owner', 'Owner', ?, '[]', '[]', ?)`,
      );
      raw.transaction(() => {
        for (let i = 0; i < 60_000; i++) {
          const id = `msg_${String(i).padStart(26, "0")}`;
          const ts = `2026-01-${String(1 + (i % 28)).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`;
          const content = i === 42_123
            ? "Found the **quicksilver** needle\n\n<helm_point_context>\nPointed at: SecretXmlToken\n</helm_point_context>"
            : `Regular chat message number ${i} discussing routine operations`;
          insertMsg.run(id, thrId, content, ts);
        }
      })();
      insertMsg.finalize();
      raw.close();

      // First open: migrates to v23 and builds the 60,000-message clean search index once.
      const t0 = performance.now();
      const core1 = new HelmCore({ path: dbPath });
      const buildMs = performance.now() - t0;
      try {
        expect(core1.db.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
        const count = core1.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM message_search")?.n;
        expect(count).toBe(60_000);
        // Should finish quickly on 60k messages (budget 15s for loaded CI, typically < 1.5s locally).
        expect(buildMs).toBeLessThan(15_000);

        const q0 = performance.now();
        const hits = core1.searchThreads({ query: "quicksilver needle" }).items;
        const queryMs = performance.now() - q0;
        expect(hits).toHaveLength(1);
        expect(hits[0]!.snippet).toBe("Found the quicksilver needle");
        expect(hits[0]!.snippet).not.toContain("**");
        expect(queryMs).toBeLessThan(500);
        expect(core1.searchThreads({ query: "SecretXmlToken" }).items).toEqual([]);
      } finally {
        core1.close();
      }

      // Second open: already indexed (local_meta flag set), must be instant (no rebuild).
      const t1 = performance.now();
      const core2 = new HelmCore({ path: dbPath });
      const reopenMs = performance.now() - t1;
      try {
        expect(reopenMs).toBeLessThan(1_000);
        expect(core2.searchThreads({ query: "quicksilver" }).items).toHaveLength(1);
      } finally {
        core2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
