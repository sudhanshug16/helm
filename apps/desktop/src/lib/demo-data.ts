import {
  AgentRun, Allowance, BoundaryProposal, Breadcrumb, ConnectorConfig, DecisionRequest, EventRoutingRule,
  instantiateDefaultRolePacks, MemoryFact, newId, PodNode, QuietTimeConfig, Task, Thread, ThreadMessage,
  WorkingMemoryBlock, formatTaskKey, type TaskDomain, type TaskStatus, type TaskPriority,
} from "@helm/protocol";

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

export const demoToolInventory = {
  mcp: [{ name: "GitHub", detail: "Repository and pull request tools" }, { name: "Workspace", detail: "Tasks, decisions and memory" }],
  cli: [{ name: "gh", detail: "GitHub CLI" }, { name: "codex", detail: "Code review runner" }, { name: "tailscale", detail: "Pod mesh" }],
};

export function createDemoData() {
  const roles = instantiateDefaultRolePacks(at(7200));
  const [orchestrator, builder, support, bizops, growth] = roles.map((role) => role.id);
  if (!orchestrator || !builder || !support || !bizops || !growth) throw new Error("Missing default role packs");

  const input: [number, string, TaskStatus, TaskDomain, TaskPriority, typeof builder, string[]][] = [
    [144, "Make webhook retries idempotent", "backlog", "engineering", "normal", builder, ["Reliability"]],
    [143, "Prepare the January renewal brief", "backlog", "ops", "normal", bizops, ["Vendor: Linear"]],
    [142, "Instrument onboarding drop-off", "backlog", "hybrid", "low", growth, ["Analytics"]],
    [138, "Harden event delivery on reconnect", "working", "engineering", "high", builder, ["Platform"]],
    [136, "Triage enterprise SSO rollout", "working", "ops", "high", support, ["Reporter: Priya", "Enterprise"]],
    [132, "Move pod health into the workspace header", "working", "engineering", "normal", builder, ["Desktop"]],
    [141, "Roll back the webhook dispatcher", "needs_decision", "engineering", "urgent", orchestrator, ["Production"]],
    [137, "Send the Acme incident follow-up", "needs_decision", "ops", "high", support, ["Vendor: Acme"]],
    [127, "Review the annual observability quote", "needs_decision", "ops", "normal", bizops, ["Vendor: Datadog"]],
    [131, "Add EU data residency controls", "parked", "engineering", "normal", builder, ["Security"]],
    [123, "Align Q1 launch checklist with Support", "parked", "hybrid", "low", growth, ["Launch"]],
    [134, "Ship navigation and keyboard shortcuts", "ready", "engineering", "high", builder, ["Desktop"]],
    [129, "Publish the partner release brief", "ready", "ops", "normal", growth, ["Release"]],
    [121, "Persist per-role token usage", "shipped", "engineering", "normal", builder, ["Telemetry"]],
    [119, "Document the production rollback process", "shipped", "hybrid", "normal", orchestrator, ["Runbook"]],
    [112, "Evaluate legacy alerting vendors", "archived", "ops", "low", bizops, ["Evaluation"]],
  ];
  const tasks = input.map(([number, title, status, domain, priority, ownerRoleId, labels], index) => Task.parse({
    id: newId("task"), key: formatTaskKey(number), title, status, domain, priority, ownerRoleId, labels,
    createdBy: index % 3 === 0 ? "Sudhanshu" : roles.find((role) => role.id === ownerRoleId)?.name ?? "Helm",
    createdAt: at(1000 + index * 120), updatedAt: at(15 + index * 9),
    description: number === 138
      ? "## Context\nPod reconnects can replay events while prior deliveries are still in flight.\n\n- Resume from the last acknowledged sequence\n- Preserve ordering for each pod\n- Verify behavior through a full disconnect and recovery"
      : `## ${title}\n${domain === "ops" ? "Capture the decision and link the source of record before closing this out." : "Track progress and follow-up in the task thread. Record verification in the timeline."}`,
    dueAt: [136, 137, 127].includes(number) ? at(-360 - index * 40) : undefined,
    shippedAt: status === "shipped" ? at(130) : undefined,
    archivedAt: status === "archived" ? at(320) : undefined,
    pr: [138, 132, 134, 121].includes(number) ? {
      repo: "helm-platform/helm", number: number === 138 ? 482 : number === 132 ? 476 : number === 134 ? 479 : 463,
      url: `https://github.com/helm-platform/helm/pull/${number === 138 ? 482 : number === 132 ? 476 : number === 134 ? 479 : 463}`,
      headSha: "71e1b4aed3f01b4c2af6",
      ciStatus: number === 138 ? "running" : number === 132 ? "pending" : "passed",
      codexClean: number !== 132, codexReviewSha: number === 138 ? "62e6c8d9bfe5551" : number === 132 ? undefined : "71e1b4aed3f01b4c2af6",
      hasUxChanges: [132, 134].includes(number), screenshotsAttached: number === 134,
      deployStatus: number === 121 ? "deployed" : "none",
    } : undefined,
  }));
  const task = (number: number) => {
    const match = tasks.find((item) => item.key === formatTaskKey(number));
    if (!match) throw new Error(`Missing demo task ${number}`);
    return match;
  };

  const main = roles.map((role) => Thread.parse({
    id: newId("thread"), roleId: role.id, title: role.name, kind: "role_main", createdAt: at(3000), updatedAt: at(15),
  }));
  const taskThreads = [task(141), task(138), task(137), task(134), task(136)].map((item, index) => {
    const thread = Thread.parse({
      id: newId("thread"), roleId: item.ownerRoleId, title: item.title, kind: "task_thread", taskId: item.id,
      unreadCount: index < 3 ? 3 - index : 0, createdAt: at(640), updatedAt: at(4 + index * 14),
    });
    item.threadId = thread.id;
    return thread;
  });
  const builderMain = main.find((thread) => thread.roleId === builder)!;
  const side = Thread.parse({
    id: newId("thread"), roleId: builder, title: "Replay fixture design", kind: "side_chat", taskId: task(138).id,
    parentThreadId: builderMain.id, autoArchiveOnTaskLand: true, unreadCount: 2, createdAt: at(50), updatedAt: at(12),
  });
  const threads = [...main, ...taskThreads, side];
  const messages = threads.flatMap((thread, index) => {
    const role = roles.find((item) => item.id === thread.roleId)!;
    const content = thread.taskId === task(141).id
      ? "Error rate on the webhook dispatcher rose after the last deploy. The previous revision is ready for a rollback."
      : thread.taskId === task(138).id
        ? "I pushed the reconnect fixture to PR #482. CI is running, and Codex needs to review the new head."
        : thread.taskId === task(137).id
          ? "The incident follow-up is ready for review. I removed internal IDs and kept the remediation timeline."
          : thread.kind === "role_main"
            ? `I'm here to help with ${role.defaultDomain === "hybrid" ? "work across the workspace" : role.defaultDomain}. What should we look at?`
            : "I added the latest context to the task and updated the verification checklist.";
    return [
      ThreadMessage.parse({ id: newId("message"), threadId: thread.id, authorType: "owner", authorId: "owner",
        authorName: "Sudhanshu", content: thread.kind === "role_main" ? "What’s on your radar today?" : "Can you share the latest status?", createdAt: at(90 + index) }),
      ThreadMessage.parse({ id: newId("message"), threadId: thread.id, authorType: "agent", authorId: role.id,
        authorName: role.name, content, createdAt: thread.updatedAt }),
    ];
  });
  const breadcrumbs = tasks.flatMap((item) => [
    Breadcrumb.parse({ id: newId("breadcrumb"), taskId: item.id, kind: "task_created", label: "Created task", actorId: item.createdBy, createdAt: item.createdAt }),
    ...(item.pr ? [
      Breadcrumb.parse({ id: newId("breadcrumb"), taskId: item.id, kind: "pr_opened", label: `Opened pull request #${item.pr.number}`, actorId: builder, createdAt: at(205) }),
      Breadcrumb.parse({ id: newId("breadcrumb"), taskId: item.id, kind: "ci_status_changed", label: `CI ${item.pr.ciStatus}`, actorId: "GitHub", createdAt: item.updatedAt }),
    ] : []),
    ...(item.status === "needs_decision" ? [Breadcrumb.parse({ id: newId("breadcrumb"), taskId: item.id, kind: "decision_requested",
      label: "Requested an owner decision", actorId: item.ownerRoleId, createdAt: item.updatedAt })] : []),
  ]);
  const decision = (number: number, draft: Partial<DecisionRequest>) => DecisionRequest.parse({
    id: newId("decision"), taskId: task(number).id, threadId: task(number).threadId,
    roleId: task(number).ownerRoleId, actionDigest: `demo-action-${number}`, createdAt: task(number).updatedAt, ...draft,
  });
  const decisions = [
    decision(141, { requesterType: "agent", requesterName: "Orchestrator", actionTool: "deploy.rollback",
      actionTarget: "production/webhook-dispatcher", riskClass: "low_write", urgentBypass: true,
      summary: "Roll back the production webhook dispatcher",
      previewPayload: { region: "us-east-1", currentRevision: "e81fd92", targetRevision: "4ce8b01", reason: "Delivery errors rose to 8.2%", credentials: "[redacted]" } }),
    decision(137, { requesterType: "team_member", requesterName: "Maya Chen", actionTool: "slack.post_message",
      actionTarget: "#acme-shared", riskClass: "external_comms", summary: "Send the Acme incident follow-up",
      previewPayload: { text: "We restored delivery at 09:42 UTC. We’ll share a full timeline tomorrow.", recipients: "[redacted]" } }),
    decision(127, { requesterType: "owner", requesterName: "Sudhanshu", actionTool: "email.send",
      actionTarget: "vendor:datadog", riskClass: "external_comms", summary: "Request the corrected annual quote",
      previewPayload: { subject: "Revised annual observability quote", term: "12 months", account: "[redacted]" } }),
  ];
  const proof = messages.find((message) => message.authorName === "Builder")!.id;
  const facts = [
    ["Webhook dispatcher", "source of record", "GitHub · helm-platform/helm", "source_of_record"],
    ["Acme", "incident updates channel", "#acme-shared", "entity"],
    ["Production deploys", "requires", "A clean Codex review on the current SHA", "rule"],
    ["Owner", "prefers", "One focused decision per approval request", "preference"],
    ["Webhook dispatcher", "retry policy", "Exponential backoff with jitter", "decision"],
  ].map(([entity, predicate, object, factType], index) => MemoryFact.parse({
    id: newId("memory"), entity, predicate, object, factType, confidence: 0.99 - index * 0.03, provenanceMessageIds: [proof],
    validFrom: at(2400 + index * 120), ingestedAt: at(1100 + index * 240),
  }));
  const retry = facts[4]!;
  facts.push(MemoryFact.parse({ ...retry, id: newId("memory"), object: "Fixed delay, three retries",
    validFrom: at(9800), ingestedAt: at(9740), validUntil: retry.validFrom, supersededBy: retry.id }));
  const proposals = [
    ["Use the incident runbook for rollback targets", "Production and staging deploys use different revision paths.", "Require an exact environment, service, and revision for every rollback."],
    ["Limit vendor updates to approved channels", "The last three external follow-ups were approved for shared customer channels.", "Require approval for new external channels."],
  ].map(([title, rationale, proposedRule], index) => BoundaryProposal.parse({
    id: newId("proposal"), title, rationale, proposedRule, evidenceMessageIds: [proof], createdAt: at(30 + index * 70),
  }));
  const blocks = [
    WorkingMemoryBlock.parse({ id: newId("block"), scope: "global", scopeId: "global", label: "Workspace brief", version: 3,
      content: "# Workspace brief\n\n- Link decisions to their tasks.\n- Check source-of-record references before sending updates.",
      updatedAt: at(240), updatedBy: "owner" }),
    ...roles.map((role) => WorkingMemoryBlock.parse({ id: newId("block"), scope: "role", scopeId: role.id, label: role.name,
      content: `# ${role.name}\n\n${role.description}`, version: 1, updatedAt: at(220), updatedBy: "owner" })),
  ];
  const pods = [
    PodNode.parse({ id: newId("pod"), name: "Studio", baseUrl: "http://127.0.0.1:4242", isAnchor: true, status: "online",
      capabilities: { os: "macos", arch: "arm64", browsers: ["chrome_extension", "managed_playwright"], hasT3: true },
      lastHeartbeatAt: at(0), version: "0.1.0" }),
    PodNode.parse({ id: newId("pod"), name: "Build Station", baseUrl: "http://100.92.18.7:4242", tailscaleIp: "100.92.18.7",
      status: "online", capabilities: { os: "linux", arch: "x64", browsers: ["managed_playwright"], hasT3: true },
      lastHeartbeatAt: at(1), version: "0.1.0" }),
  ];
  const runs = [builder, orchestrator, support, bizops, growth].map((agentId, index) => AgentRun.parse({
    id: newId("run"), agentId, threadId: taskThreads[index]?.id, taskId: taskThreads[index]?.taskId,
    podId: pods[index % 2]?.id, status: ["running", "waiting_decision", "running", "completed", "completed"][index],
    model: roles.find((role) => role.id === agentId)?.modelConfig.model,
    inputTokens: 18_600 + 3820 * index, outputTokens: 1200 + 410 * index, cachedTokens: 2180 * index,
    estimatedCostUsd: 0.32 + 0.18 * index, startedAt: at(9 + 8 * index), finishedAt: index > 2 ? at(12) : undefined,
    summary: ["Verifying reconnect ordering", "Waiting for rollout approval", "Drafting customer update", "Collected renewal quotes", "Checked release brief"][index],
  }));
  const connectors = [
    ["slack", "Slack Socket Mode"], ["github", "GitHub Webhooks"], ["webhook", "Generic Webhooks"],
    ["android", "Android Bridge"], ["cron", "Cron"],
  ].map(([kind, name], index) => ConnectorConfig.parse({
    id: newId("connector"), kind, name, status: index === 3 ? "disconnected" : "connected",
    lastEventAt: index === 3 ? undefined : at(14 * index + 2),
  }));
  const rules = [
    EventRoutingRule.parse({ id: newId("rule"), name: "Support triage", source: "slack", matchPattern: "#support:**",
      action: "create_task", targetRoleId: support, priority: 20 }),
    EventRoutingRule.parse({ id: newId("rule"), name: "Repository events", source: "github", matchPattern: "helm-platform/helm:**",
      action: "wake_role", targetRoleId: builder, priority: 10 }),
  ];
  const allowances = [
    Allowance.parse({ id: newId("allowance"), grantedBy: "owner", roleId: support, toolPattern: "slack.post_message",
      targetPattern: "#internal-support", usesToday: 2, maxUsesPerDay: 10, expiresAt: at(-14400), createdAt: at(1700) }),
  ];
  return { tasks, breadcrumbs, threads, messages, roles, runs, decisions, facts, proposals, blocks, pods, connectors,
    rules, allowances, quiet: QuietTimeConfig.parse({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" }) };
}
