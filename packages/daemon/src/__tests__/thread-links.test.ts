import { afterAll, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { DEFAULT_MAIN_AGENT_ID } from "@helm/protocol";
import { T3McpWatcher } from "../integrations/t3-mcp-watcher";
import type { McpCallResult } from "../tools/mcp-client";
import { cleanupDirs, openStream, startDaemon } from "./helpers";

afterAll(cleanupDirs);

const OWNER = { type: "owner" as const, id: "owner", name: "Owner" };
const okOutput = (res: unknown) => {
  expect((res as { status: string }).status).toBe("ok");
  return (res as { output: any }).output;
};

describe("generic chat links agent tools & stream events", () => {
  test("helm_chat_link_attach / list / update / remove support github_pr, slack_thread, webhook, url, and custom kinds", async () => {
    const t = await startDaemon();
    try {
      const { core, tools } = t.daemon;
      const stream = await openStream(t.url);
      stream.send({ kind: "subscribe", topics: ["thread"] });
      await stream.waitFor((f) => f.kind === "hello");
      // Ensure subscribe frame is processed before invoking in-process tools.
      expect((await t.rpc("threads.links.list", {})).items).toEqual([]);

      const task = core.createTask({ title: "Track release" });
      const chat = core.createThread({
        roleId: DEFAULT_MAIN_AGENT_ID,
        kind: "side_chat",
        title: "Release thread",
        taskId: task.id,
      });
      const ctx = { requester: OWNER, roleId: DEFAULT_MAIN_AGENT_ID as never, threadId: chat.id };

      // 1. github_pr accepts a full GitHub PR URL and normalizes externalId + url + meta.
      const prAttached = okOutput(
        await tools.invoke(
          "helm_chat_link_attach",
          {
            kind: "github_pr",
            externalId: "https://github.com/acme/helm/pull/5307/files",
            title: "Add chat links",
            status: "open",
          },
          ctx,
        ),
      );
      expect(prAttached.created).toBe(true);
      expect(prAttached.link).toMatchObject({
        threadId: chat.id,
        kind: "github_pr",
        externalId: "acme/helm#5307",
        url: "https://github.com/acme/helm/pull/5307",
        title: "Add chat links",
        status: "open",
        watchEnabled: true,
        meta: { repo: "acme/helm", number: 5307 },
      });
      const updatedEv = await stream.waitEvent("thread.link.updated", (e) => e.link.id === prAttached.link.id);
      expect(updatedEv.link.externalId).toBe("acme/helm#5307");

      // 2. Attach slack_thread, webhook, url, and a custom kind (`linear_issue`).
      const slackAttached = okOutput(
        await tools.invoke(
          "helm_chat_link_attach",
          { kind: "slack_thread", externalId: "C123:1700000000.000100", title: "#eng thread" },
          ctx,
        ),
      );
      const webhookAttached = okOutput(
        await tools.invoke(
          "helm_chat_link_attach",
          { kind: "webhook", externalId: "deploy-events", title: "Deploy alerts" },
          ctx,
        ),
      );
      const customAttached = okOutput(
        await tools.invoke(
          "helm_chat_link_attach",
          {
            kind: "linear_issue",
            externalId: "ENG-421",
            url: "https://linear.app/acme/issue/ENG-421",
            title: "Fix latency spike",
            meta: { priority: "high" },
          },
          ctx,
        ),
      );

      // 3. helm_chat_links_list defaults to the current thread and also supports taskId / kind filters.
      const currentLinks = okOutput(await tools.invoke("helm_chat_links_list", {}, ctx)).links;
      expect(currentLinks).toHaveLength(4);
      expect(currentLinks.map((l: { kind: string }) => l.kind).sort()).toEqual([
        "github_pr",
        "linear_issue",
        "slack_thread",
        "webhook",
      ]);

      const byTaskKey = okOutput(await tools.invoke("helm_chat_links_list", { taskId: task.key, kind: "linear_issue" }, { requester: OWNER })).links;
      expect(byTaskKey).toHaveLength(1);
      expect(byTaskKey[0].id).toBe(customAttached.link.id);

      // 4. helm_chat_link_update shallow-merges meta by default and can toggle watchEnabled / replace meta.
      const patched = okOutput(
        await tools.invoke(
          "helm_chat_link_update",
          { id: customAttached.link.id, status: "in_progress", meta: { assignee: "alice" }, watchEnabled: false },
          ctx,
        ),
      ).link;
      expect(patched).toMatchObject({
        status: "in_progress",
        watchEnabled: false,
        meta: { priority: "high", assignee: "alice" },
      });

      const replaced = okOutput(
        await tools.invoke(
          "helm_chat_link_update",
          { id: customAttached.link.id, status: null, meta: { only: true }, mergeMeta: false },
          ctx,
        ),
      ).link;
      expect(replaced.status).toBeUndefined();
      expect(replaced.meta).toEqual({ only: true });

      // 5. helm_chat_link_remove soft-deletes and broadcasts `thread.link.removed`; re-attaching restores it.
      const removed = okOutput(await tools.invoke("helm_chat_link_remove", { id: webhookAttached.link.id }, ctx));
      expect(removed.ok).toBe(true);
      expect(removed.link.removedAt).toBeDefined();
      const removedEv = await stream.waitEvent("thread.link.removed", (e) => e.linkId === webhookAttached.link.id);
      expect(removedEv.threadId).toBe(chat.id);
      expect(okOutput(await tools.invoke("helm_chat_links_list", {}, ctx)).links).toHaveLength(3);

      const restored = okOutput(
        await tools.invoke("helm_chat_link_attach", { kind: "webhook", externalId: "deploy-events" }, ctx),
      );
      expect(restored.created).toBe(true);
      expect(restored.link.id).toBe(webhookAttached.link.id);
      expect(restored.link.removedAt).toBeUndefined();
      expect(slackAttached.link.kind).toBe("slack_thread");

      stream.close();
    } finally {
      await t.stop();
    }
  });
});

describe("T3McpWatcher thread_links auto-sync", () => {
  const text = (value: unknown): McpCallResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

  test("mirrors T3 watches and opened PRs into generic thread_links cleanly", async () => {
    const core = new HelmCore({ seedDefaults: true });
    let watcher: T3McpWatcher | undefined;
    try {
      const roleId = core.getDefaultRoleId()!;
      const chat = core.createThread({ roleId, kind: "side_chat", title: "Build feature" });
      let waits = 0;
      watcher = new T3McpWatcher({
        core,
        mcp: {
          callTool: async (_server, tool) => {
            if (tool === "t3_thread_wait") {
              waits++;
              return text(waits === 1 ? { status: "running", timedOut: true, title: "Implementing links" } : { status: "completed" });
            }
            return text({
              thread: {
                title: "Implementing links",
                link: "https://t3.test/t/99",
                pullRequests: [
                  { repository: "acme/helm", number: 701, url: "https://github.com/acme/helm/pull/701", headSha: "abcdef1234567", state: "open" },
                ],
              },
              messages: [{ role: "assistant", position: 1, text: "Opened PR #701." }],
            });
          },
        },
        waitTimeoutMs: 5,
        pollDelayMs: 0,
      });
      watcher.start();

      const { watch } = watcher.watch({
        serverName: "t3code_local",
        t3ThreadId: "t3_thr_99",
        t3RunId: "t3_run_1",
        link: "https://t3.test/t/99",
        helmThreadId: chat.id,
      });

      // Immediately mirrored as an active watched `t3_thread` link.
      const activeLinks = core.listThreadLinks({ threadId: chat.id, kind: "t3_thread" });
      expect(activeLinks).toHaveLength(1);
      expect(activeLinks[0]).toMatchObject({
        externalId: "t3code_local:t3_thr_99",
        url: "https://t3.test/t/99",
        status: "running",
        watchEnabled: true,
      });

      await watcher.settled(watch.id);

      // After settlement: `t3_thread` link reflects completed status & watchEnabled=false, AND PR #701 is attached!
      const settledT3 = core.listThreadLinks({ threadId: chat.id, kind: "t3_thread" })[0]!;
      expect(settledT3).toMatchObject({
        title: "Implementing links",
        status: "completed",
        watchEnabled: false,
      });

      const prLinks = core.listThreadLinks({ threadId: chat.id, kind: "github_pr" });
      expect(prLinks).toHaveLength(1);
      expect(prLinks[0]).toMatchObject({
        externalId: "acme/helm#701",
        url: "https://github.com/acme/helm/pull/701",
        status: "open",
        watchEnabled: true,
        meta: { repo: "acme/helm", number: 701, headSha: "abcdef1234567", source: "t3_code" },
      });
    } finally {
      await watcher?.stop();
      core.close();
    }
  });
});
