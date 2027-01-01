import { expect, test } from "bun:test";
import { projectThreadId, type Matter, type Project, type Task, type Thread } from "@helm/protocol";
import { SETTINGS_TABS } from "../../views/SettingsView";
import { searchSections } from "../search-list";
import { helmItems, searchHelmd, searchItems, SETTINGS_PAGES } from "../search-source";

const AT = "2026-01-10T12:00:00.000Z";
const thread = (id: string, title: string, more: object = {}) => ({ id, title, kind: "side_chat", status: "active", updatedAt: AT, ...more }) as Thread;
const task = (id: string, title: string, more: object = {}) => ({ id, key: `HLM-${id}`, title, status: "working", labels: [], updatedAt: AT, ...more }) as unknown as Task;
const PROJECT = "prj_01JH8Z6Q4M0000000000000001";
const none = { apps: [], automations: [], clips: [] };
const lists = (more: object) => ({ threads: [], tasks: [], projects: [], matters: [], ...more }) as Parameters<typeof helmItems>[0];
const find = (items: ReturnType<typeof helmItems>, typed: string) => searchSections(items, typed).flatMap((section) => section.items.map((item) => item.key));

test("archived chats are found, after the others; background work is not", () => {
  const items = helmItems(lists({ threads: [thread("a", "Trip to Oslo", { status: "archived" }), thread("b", "Trip to Bergen"), thread("c", "Trip check", { handoff: {} }), thread("d", "Trip", { kind: "system_internal" })] }), none);
  expect(find(items, "trip")).toEqual(["chat:b", "chat:a"]);
  expect(items.find((item) => item.key === "chat:a")!.detail).toBe("Archived");
});

test("a task and its own chat are one thing, and so are a project and its chat", () => {
  const project = { id: PROJECT, name: "Trip", description: "", createdAt: AT } as unknown as Project;
  const items = helmItems(lists({
    threads: [thread("t", "Book the trip", { kind: "task_thread", taskId: "1" }), thread("s", "Trip question", { taskId: "1" }), thread(projectThreadId(project.id), "Trip")],
    tasks: [task("1", "Book the trip", { threadId: "t" })], projects: [project, { ...project, id: `${PROJECT.slice(0, -1)}2`, name: "Trip, old", archivedAt: AT }],
  }), none);
  expect(find(items, "trip").sort()).toEqual(["chat:s", `project:${PROJECT}`, "task:1"]);
  expect(items.find((item) => item.key === "task:1")!.also).toEqual(["chat:t"]);
  expect(find(items, "HLM-1")).toContain("task:1");
});

test("apps, automations, clips and memory lead to their own pages", () => {
  const items = helmItems(lists({ matters: [{ id: "m1", title: "Oslo hotel", summary: "Likes the harbour", lastOccurredAt: AT } as unknown as Matter, { id: "m2", title: "Oslo, old", summary: "", lastOccurredAt: AT, archivedAt: AT } as unknown as Matter] }), {
    apps: [{ id: "a1", name: "Oslo planner", updatedAt: AT }], automations: [{ manifest: { id: "n1", name: "Oslo news", kind: "headless", tags: [], updatedAt: AT } }, { manifest: { id: "n2", name: "Oslo page", kind: "ui", tags: [], updatedAt: AT } }],
    clips: [{ id: "c1", title: "Oslo walk", createdAt: AT }],
  } as never);
  expect(searchSections(items, "oslo").flatMap((section) => section.items.map((item) => item.target)).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
    { place: { place: "apps", id: "a1" } }, { place: { place: "automations", id: "n1" } }, { place: { place: "clips", id: "c1" } }, { place: { place: "memory", id: "m1" } }, { place: { place: "scripted", id: "n2" } }]);
  expect(find(items, "harbour")).toEqual(["memory:m1"]);
});

test("Helm's commands and every settings page can be typed", () => {
  const items = helmItems(lists({}), none);
  expect(find(items, "new chat")[0]).toBe("place:new-chat");
  expect(find(items, "settings")[0]).toBe("place:settings");
  expect(find(items, "microphone")).toContain("settings:permissions");
  expect(Object.entries(SETTINGS_PAGES).map(([id, [title]]) => [id, title])).toEqual(SETTINGS_TABS.filter((tab) => tab.id !== "harnesses").map((tab) => [tab.id, tab.label]));
});

test("a list helmd doesn't answer keeps what it had, and the rest still comes", async () => {
  const answers: Record<string, unknown> = { "studio.list": { items: [{ id: "a1", name: "Planner", updatedAt: AT }] }, "automations.list": { items: [] }, "clips.list": { clips: [] } };
  const callSystem = (async (method: string) => { if (!answers[method]) throw new Error("away"); return answers[method]; }) as never;
  expect(find(await searchItems({ ...lists({}), callSystem } as never), "planner")).toEqual(["app:a1"]);
  delete answers["studio.list"]; answers["clips.list"] = { clips: [{ id: "c1", title: "Planner demo", createdAt: AT }] };
  expect(find(await searchItems({ ...lists({}), callSystem } as never), "planner").sort()).toEqual(["app:a1", "clip:c1"]);
});

test("words inside chats are asked of helmd; background work stays out, and one search that fails doesn't stop the others", async () => {
  const call = (async (method: string) => {
    if (method === "threads.search") return { items: [{ threadId: "a", title: "Trip", messageId: "m1", snippet: "the  harbour\nis nice", updatedAt: AT }, { threadId: "b", title: "Quiet", updatedAt: AT }] };
    if (method === "tasks.list") return { items: [task("9", "Sailing", { status: "shipped" })] };
    throw new Error("no memory");
  }) as never;
  const found = await searchHelmd({ call, tasks: [], threads: [thread("b", "Quiet", { handoff: {} })] }, "harbour");
  expect(found.map((item) => [item.key, item.found])).toEqual([["task:9", "harbour"], ["chat:a", "harbour"]]);
  expect(found[1]).toMatchObject({ detail: "the harbour is nice", target: { place: { place: "chat", id: "a", messageId: "m1" } } });
});
