import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { HelmStreamEvent } from "@helm/protocol";
import { HelmClient } from "../../../../apps/desktop/src/lib/helm-client";
import { podRoutes, podSettings } from "../../../../apps/mobile/src/lib/pod-address";
import { cleanupDirs, openStream, OWNER_TOKEN, startDaemon, until } from "./helpers";

afterAll(cleanupDirs);

test("Desktop HelmClient uses live system RPCs and both clients receive memory events", async () => {
  const t = await startDaemon({
    config: { allowLoopbackNoAuth: false },
    coreOptions: { seedDefaults: true },
    script: [
      { toolCalls: [
        { name: "helm_memory_fact_upsert", input: { entity: "Workspace", predicate: "test", object: "bun run test" } },
        { name: "helm_memory_block_write", input: { scope: "global", scopeId: "global", label: "Notes", content: "Check logs" } },
        { name: "helm_memory_propose_boundary", input: { title: "Release notes", proposedRule: "Attach release notes." } },
      ] },
      { text: "Memory saved." },
    ],
  });
  const desktop = new HelmClient(t.url, undefined, OWNER_TOKEN);
  const settings = podSettings(t.url, OWNER_TOKEN);
  let mobile: Awaited<ReturnType<typeof openStream>> | undefined;
  try {
    expect(await desktop.health()).toMatchObject({ podId: t.daemon.core.podId, ok: true });
    const desktopEvents: HelmStreamEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      desktop.connect({ event: (event) => desktopEvents.push(event), online: resolve, offline: () => reject(new Error("Desktop stream unavailable")), reconnect() {} });
    });
    mobile = await openStream(settings.url, podRoutes.stream, { authorization: `Bearer ${settings.token}` });
    await mobile.waitFor((frame) => frame.kind === "hello");
    mobile.send({ kind: "subscribe", topics: ["memory"] });

    expect(await desktop.callSystem("browser.status", {})).toMatchObject({ chrome: { connected: false, delegatedTabs: 0 } });
    expect(await desktop.callSystem("mcp.servers.list", {})).toEqual({ servers: [] });
    const registration = await desktop.callSystem("mcp.servers.register", {
      id: "fixture", transport: "stdio", command: "unused-test-command",
    });
    expect(registration.server).toMatchObject({ id: "fixture", name: "fixture", transport: "stdio" });
    expect((await desktop.callSystem("mcp.servers.list", {})).servers).toEqual([registration.server]);
    expect((await desktop.callSystem("cli.list", {})).clis.some((cli) => cli.name === "bun")).toBe(true);

    const json = await desktop.callSystem("importer.helm_v1", { data: { tasks: [{ id: 1, display_id: "T-1", title: "JSON task" }] } });
    expect(json.report.tasks.imported).toBe(1);
    const path = join(t.daemon.config.dataDir, "v1.sqlite");
    const sqlite = new Database(path);
    try {
      sqlite.exec("CREATE TABLE tasks (id INTEGER PRIMARY KEY, display_id TEXT, title TEXT)");
      sqlite.run("INSERT INTO tasks VALUES (2, 'T-2', 'SQLite task')");
    } finally {
      sqlite.close();
    }
    expect((await desktop.callSystem("importer.helm_v1", { path })).report.tasks.imported).toBe(1);
    const { items } = await desktop.call("tasks.list", {});
    expect(items.map((task) => task.title).sort()).toEqual(["JSON task", "SQLite task"]);

    const { roles } = await desktop.call("agents.list", {});
    const roleId = roles.find((role) => role.slug === "builder")!.id;
    const { thread } = await desktop.call("threads.create", { roleId, title: "Memory integration" });
    await desktop.call("threads.send", { threadId: thread.id, content: "Never schedule releases on Fridays.", wake: false });
    const learner = await desktop.callSystem("learner.run", {});
    expect(learner.proposals).toHaveLength(1);
    await mobile.waitEvent("memory.proposal.created", ({ proposal }) => proposal.id === learner.proposals[0]?.id);

    const { runId } = await desktop.call("threads.send", { threadId: thread.id, content: "Record the workspace notes." });
    await mobile.waitEvent("memory.fact.added", ({ fact }) => fact.entity === "Workspace", 2500);
    await mobile.waitEvent("memory.block.updated", ({ block }) => block.content === "Check logs", 2500);
    await mobile.waitEvent("memory.proposal.created", ({ proposal }) => proposal.title === "Release notes", 2500);
    await until(() => desktopEvents.some((event) => event.type === "run.finished" && event.run.id === runId));

    expect(desktopEvents.filter((event) => event.type === "memory.proposal.created")).toHaveLength(2);
    expect(desktopEvents.filter((event) => event.type === "memory.fact.added")).toHaveLength(1);
    expect(desktopEvents.some((event) => event.type === "memory.block.updated" && event.block.content === "Check logs")).toBe(true);
    expect(mobile.frames.filter((frame) => frame.kind === "event" && frame.event.type === "memory.proposal.created")).toHaveLength(2);
    const final = desktopEvents.find((event) => event.type === "message.created" && event.message.runId === runId);
    expect(final).toMatchObject({ type: "message.created", message: { content: "Memory saved." } });
    if (final?.type !== "message.created") throw new Error("Missing final message");
    const deltas = desktopEvents.filter((event) => event.type === "message.delta" && event.runId === runId);
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.every((event) => event.type === "message.delta" && event.messageId === final.message.id)).toBe(true);
  } finally {
    mobile?.close();
    desktop.close();
    await t.stop();
  }
}, 15_000);
