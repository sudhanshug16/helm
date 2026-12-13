import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, type AgentRole, type Thread } from "@helm/protocol";
import { useHelmStore } from "../store/useHelmStore";
import { AgentsView, chatLabel, chatPeriod } from "../views/AgentsView";

const roleId = newId("agent");
const chat = (title: string, overrides: Partial<Thread> = {}): Thread => ({
  id: newId("thread"), roleId, title, kind: "side_chat", status: "active", autoArchiveOnTaskLand: false,
  unreadCount: 0, createdAt: "2026-12-08T09:00:00.000Z", updatedAt: "2026-12-08T09:00:00.000Z", ...overrides,
});

test("question labels distinguish repeated sources without exposing attached context", () => {
  expect(chatLabel(chat("Ask · Slack"), "Who replied?\n<helm_point_context>\nprivate")).toEqual({ title: "Who replied?", source: "Slack" });
  expect(chatLabel(chat("Point & Ask · Slack", { firstQuestion: "Where is the invoice?" }), "Follow up").title).toBe("Where is the invoice?");
  expect(chatLabel(chat("Payroll"), "Original request").title).toBe("Payroll");
  expect(chatPeriod("2026-12-08T23:59:00", new Date("2026-12-09T00:01:00"))).toBe("Yesterday");
});

test("large chat histories start with 60 recent chats and hide archived and automatic work", () => {
  const state = useHelmStore.getInitialState();
  const original = { ...state };
  const main = chat("Main", { kind: "role_main" });
  const threads = Array.from({ length: 323 }, (_, i) => chat("Point & Ask · Slack", { firstQuestion: `Question number ${i}?` }));
  try {
    Object.assign(state, { roles: [{ id: roleId, name: "Builder", slug: "builder", kind: "permanent" } as AgentRole], defaultRoleId: roleId,
      threads: [main, chat("Archived work", { status: "archived" }), chat("Hidden work", { handoff: { originRunId: newId("run"), skill: "general", effort: "high" } }), ...threads] });
    const html = renderToStaticMarkup(<AgentsView />);
    for (const text of ["Search chats and messages", "Main thread", "Unread", "Archived", "Question number 0?", "Show more chats"]) expect(html).toContain(text);
    expect(html.match(/title="Question number/g)).toHaveLength(60);
    for (const text of ["Hidden work", "Archived work", "Question number 60?", "Point &amp; Ask · Slack"]) expect(html).not.toContain(text);
  } finally { Object.assign(state, original); }
});
