import { describe, expect, test } from "bun:test";
import { createBlankApp, DEFAULT_MAIN_AGENT_ID, emptyAutomationRunTelemetry, newId, type TriggerId } from "@helm/protocol";
import { createRpcHandlers, HelmCore } from "../index";

const HOSTILE = "Ops\r\n\x1b[31mFAKE\x1b[0m\u202egnp.exe\x00";
const CTRL_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;

describe("Round 14 core security — unified cleanName across every write path & full-content redaction in lastMessage", () => {
  test("every name/title write path in core strips control chars, ANSI escapes, line breaks, and BiDi overrides", async () => {
    const core = HelmCore.open(":memory:", { podId: newId("pod") });
    core.roles.seed(DEFAULT_MAIN_AGENT_ID, {
      slug: "helm",
      name: "Helm",
      description: "Main",
      kind: "permanent",
      defaultDomain: "engineering",
      systemInstructions: "You are Helm.",
      modelConfig: { provider: "openai", model: "gpt-4o" },
      allowedTools: [],
      allowedMcpServers: [],
      autoArchiveSideChats: false,
      isDefaultPack: false,
    });
    const handlers = createRpcHandlers(core);

    // 1. Thread create & rename
    const thread = core.createThread({ title: HOSTILE, kind: "side_chat", roleId: DEFAULT_MAIN_AGENT_ID });
    expect(thread.title).not.toMatch(CTRL_RE);
    expect(thread.title).toContain("Ops");

    const renamed = await handlers["threads.rename"]({ threadId: thread.id, title: HOSTILE }, {});
    expect(renamed.thread.title).not.toMatch(CTRL_RE);
    await expect(
      handlers["threads.rename"]({ threadId: thread.id, title: "\r\n\x00\u202e" }, {}),
    ).rejects.toThrow(/empty/i);

    // 2. Task create & update
    const task = core.tasks.create({ title: HOSTILE, domain: "engineering", priority: "normal" });
    expect(task.title).not.toMatch(CTRL_RE);
    const updatedTask = core.tasks.update(task.id, { title: `Fix\n${HOSTILE}` });
    expect(updatedTask.title).not.toMatch(CTRL_RE);
    expect(() => core.tasks.create({ title: "\x00\r\n\u202e", domain: "engineering", priority: "normal" })).toThrow(/empty/i);

    // 3. Project create & update
    const project = core.projects.create({ name: HOSTILE });
    expect(project.name).not.toMatch(CTRL_RE);
    const updatedProject = core.projects.update({ id: project.id, name: `Proj\n${HOSTILE}` });
    expect(updatedProject.name).not.toMatch(CTRL_RE);

    // 4. App create & commitVersion
    const appDoc = createBlankApp({ name: HOSTILE });
    const createdApp = core.apps.create({ doc: appDoc });
    expect(createdApp.app.name).not.toMatch(CTRL_RE);
    expect(createdApp.doc.name).not.toMatch(CTRL_RE);
    const updatedApp = core.apps.commitVersion({
      appId: createdApp.app.id,
      doc: { ...createdApp.doc, name: `App2\r\n${HOSTILE}` },
      by: "me",
      words: "rename",
    });
    expect(updatedApp.app.name).not.toMatch(CTRL_RE);

    // 5. Trigger write
    const trigId = newId("trigger") as TriggerId;
    core.triggers.write(trigId, {
      name: HOSTILE,
      enabled: true,
      when: { kind: "once", at: "2026-01-02T00:00:00.000Z", timezone: "UTC" },
      say: "Check status",
      threadId: thread.id,
      homePodId: core.podId,
      since: "2026-01-01T00:00:00.000Z",
    });
    expect(core.triggers.get(trigId)?.name).not.toMatch(CTRL_RE);

    // 6. Issue report & ChatUi & AutomationRun
    const issue = core.issues.create({ kind: "helm_bug", severity: "low", title: HOSTILE, description: "details" });
    expect(issue.title).not.toMatch(CTRL_RE);

    const ui = core.chatUis.create({
      threadId: thread.id,
      title: HOSTILE,
      fallback: "ok",
      kind: "html",
      payload: { html: "<p>ok</p>" },
    });
    expect(ui.title).not.toMatch(CTRL_RE);

    const autoRun = core.automationRuns.record({
      runId: "mrun_01TEST",
      automationId: "auto_01TEST",
      automationName: HOSTILE,
      triggerKind: "manual",
      status: "ok",
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:01.000Z",
      durationMs: 1000,
      logs: [],
      telemetry: emptyAutomationRunTelemetry(),
    });
    expect(autoRun.automationName).not.toMatch(CTRL_RE);

    core.close();
  });

  test("threads.list lastMessage redacts full content before cutting (never leaks PEM keys or secrets past char 600)", () => {
    const core = HelmCore.open(":memory:", { podId: newId("pod") });
    core.roles.seed(DEFAULT_MAIN_AGENT_ID, {
      slug: "helm",
      name: "Helm",
      description: "Main",
      kind: "permanent",
      defaultDomain: "engineering",
      systemInstructions: "You are Helm.",
      modelConfig: { provider: "openai", model: "gpt-4o" },
      allowedTools: [],
      allowedMcpServers: [],
      autoArchiveSideChats: false,
      isDefaultPack: false,
    });
    const thread = core.createThread({ title: "Key test", kind: "side_chat", roleId: DEFAULT_MAIN_AGENT_ID });
    const longPem = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC9SUPERSECRETBODY",
      ...Array.from({ length: 30 }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"),
      "-----END PRIVATE KEY-----",
    ].join("\n");
    core.replyToThread(thread.id, {
      authorType: "owner",
      authorId: "owner",
      authorName: "Owner",
      content: longPem,
    });
    const row = core.listThreads({ status: "active", limit: 20 }).items.find((t) => t.id === thread.id);
    expect(row?.lastMessage?.text).toBe("[redacted private key]");
    core.close();
  });

  test("R15-F4: syncTaskThreadTitles emits zero ops on subsequent starts for >195-char task titles and dirty legacy titles", () => {
    const core = HelmCore.open(":memory:", { podId: newId("pod") });
    core.roles.seed(DEFAULT_MAIN_AGENT_ID, {
      slug: "helm",
      name: "Helm",
      description: "Main",
      kind: "permanent",
      defaultDomain: "engineering",
      systemInstructions: "You are Helm.",
      modelConfig: { provider: "openai", model: "gpt-4o" },
      allowedTools: [],
      allowedMcpServers: [],
      autoArchiveSideChats: false,
      isDefaultPack: false,
    });
    const longTitle = "A".repeat(198);
    const task = core.tasks.create({ title: longTitle, domain: "engineering", priority: "normal" });
    core.threads.ensureTaskThread(task.id);
    const opsAfterFirst = core.oplog.exportOpsSince({}).length;
    expect(core.threads.syncTaskThreadTitles()).toBe(0);
    expect(core.oplog.exportOpsSince({}).length).toBe(opsAfterFirst);
    core.close();
  });
});
