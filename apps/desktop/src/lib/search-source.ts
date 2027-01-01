/** Helm's things for the search panel, from the lists the hidden page keeps up to date anyway. */
import {
  chatPreview, projectThreadId, searchSnippet, withoutTaskKey,
  type AutomationSummary, type ClipRecord, type Matter, type Project, type StudioAppSummary, type Task, type Thread, type ThreadSearchHit,
} from "@helm/protocol";
import type { useHelmStore } from "../store/useHelmStore";
import { activeProjects } from "./presentation";
import type { HelmPlace } from "./places-url";
import { placeKey, type SearchItem } from "./search-list";

type Lists = { threads: readonly Thread[]; tasks: readonly Task[]; projects: readonly Project[]; matters: readonly Matter[] };
interface Made { apps: readonly StudioAppSummary[]; automations: readonly AutomationSummary[]; clips: readonly ClipRecord[] }

const ms = (at: string | undefined) => (at && Date.parse(at)) || undefined;
const line = (text: string | undefined, max = 120) => text?.replace(/\s+/g, " ").trim().slice(0, max) || undefined;
const go = (place: HelmPlace, title: string, words: string[]): SearchItem => ({ key: placeKey(place), group: "Helm", title, words, lift: 2, target: { place } });

/** Helm's settings pages, as `SettingsView` names them. Harnesses & Runs shows only with Developer Mode, which this page can't see. */
export const SETTINGS_PAGES: Readonly<Record<string, readonly [title: string, ...words: string[]]>> = {
  general: ["General", "typing", "theme", "crash reports", "developer mode"], habits: ["Habits", "always ask", "approvals"], memory: ["Memory", "remember", "facts"],
  quiet: ["Quiet Time", "do not disturb", "notifications"], permissions: ["Permissions", "microphone", "camera", "screen recording", "accessibility"],
  dictation: ["Dictation", "voice", "hotkey", "ask helm shortcut"], pods: ["Pods & Mesh", "tailscale", "sync"], hub: ["Helm Hub", "team", "api key"],
  integrations: ["Integrations", "connectors", "mcp", "slack", "github"], skills: ["Skills", "runbooks"], secrets: ["Secrets", "api keys", "passwords"], updates: ["Updates", "version", "release"],
};

const COMMANDS: readonly SearchItem[] = [
  go({ place: "new-chat" }, "New Chat", ["ask", "start"]),
  { key: "action:ask", group: "Helm", title: "Ask Helm", words: ["screen", "question", "voice"], lift: 2, target: { action: "ask" } },
  { key: "action:record", group: "Helm", title: "Record a Clip", words: ["screen recording", "video"], lift: 2, target: { action: "record" } },
  go({ place: "board" }, "Work", ["tasks", "board"]), go({ place: "apps" }, "Apps", ["studio"]), go({ place: "automations" }, "Automations", ["schedule"]),
  go({ place: "chats" }, "All Chats", ["history", "archive"]), go({ place: "clips" }, "Clips", ["recordings", "videos"]), go({ place: "memory" }, "Memory", ["remember"]),
  go({ place: "settings" }, "Settings", ["preferences", "options"]),
  ...Object.entries(SETTINGS_PAGES).map(([tab, [title, ...words]]): SearchItem => ({ ...go({ place: "settings", tab }, title, ["settings", ...words]), detail: "Settings", lift: 0 })),
];

const taskItem = (task: Task, chats: readonly string[] = []): SearchItem => {
  const done = task.status === "shipped" || task.status === "archived";
  return { key: `task:${task.id}`, also: chats.map((id) => `chat:${id}`), group: "Work", title: task.title, detail: task.key, words: [...task.labels, ...(task.pr ? [`${task.pr.repo} #${task.pr.number}`] : [])],
    at: ms(task.updatedAt), lift: done ? -4 : 2, target: { place: { place: "board", id: task.id } } };
};
const matterItem = (matter: Matter): SearchItem => ({ key: `memory:${matter.id}`, group: "Memory", title: matter.title, words: [line(matter.summary, 300) ?? ""], at: ms(matter.lastOccurredAt), target: { place: { place: "memory", id: matter.id } } });

export function helmItems({ threads, tasks, projects, matters }: Lists, { apps, automations, clips }: Made): SearchItem[] {
  // The chat a task has of its own is the task, and the chat of a project is the project.
  const own = new Map<string, string[]>(), taken = new Set<string>(), taskById = new Map(tasks.map((task) => [task.id, task]));
  for (const task of tasks) if (task.threadId) { own.set(task.id, [task.threadId]); taken.add(task.threadId); }
  for (const thread of threads) if (thread.kind === "task_thread" && thread.taskId && taskById.has(thread.taskId) && !taken.has(thread.id)) { own.set(thread.taskId, [...(own.get(thread.taskId) ?? []), thread.id]); taken.add(thread.id); }
  const active = activeProjects(projects);
  for (const project of active) taken.add(projectThreadId(project.id));
  return [
    ...COMMANDS,
    ...threads.filter((thread) => !thread.handoff && thread.kind !== "system_internal" && !taken.has(thread.id)).map((thread): SearchItem => {
      const task = thread.taskId ? taskById.get(thread.taskId) : undefined, archived = thread.status === "archived";
      const preview = chatPreview({ thread, task }), number = task?.key ?? preview.taskKey;
      return { key: `chat:${thread.id}`, group: "Chats", title: preview.shortTitle, detail: [number, archived && "Archived"].filter(Boolean).join(" · ") || undefined, ...(task && { words: [task.title] }),
        at: ms(thread.updatedAt), ...(archived && { lift: -6 }), target: { place: { place: "chat", id: thread.id } } };
    }),
    ...tasks.map((task) => taskItem(task, own.get(task.id))),
    ...active.map((project): SearchItem => ({ key: `project:${project.id}`, also: [`chat:${projectThreadId(project.id)}`], group: "Projects", title: project.name, words: [line(project.description) ?? ""], lift: 1, target: { project: project.id } })),
    ...apps.map((app): SearchItem => ({ key: `app:${app.id}`, group: "Apps", title: app.name, words: [line(app.description) ?? ""], at: ms(app.updatedAt), target: { place: { place: "apps", id: app.id } } })),
    ...automations.map(({ manifest }): SearchItem => ({ key: `automation:${manifest.id}`, group: manifest.kind === "ui" ? "Apps" : "Automations", title: manifest.name, words: [line(manifest.description) ?? "", ...manifest.tags],
      at: ms(manifest.updatedAt), target: { place: { place: manifest.kind === "ui" ? "scripted" : "automations", id: manifest.id } } })),
    ...clips.map((clip): SearchItem => ({ key: `clip:${clip.id}`, group: "Clips", title: clip.title, words: [line(clip.summary) ?? ""], at: ms(clip.createdAt), target: { place: { place: "clips", id: clip.id } } })),
    ...matters.filter((matter) => !matter.archivedAt).map(matterItem),
  ];
}

const hitItem = (hit: ThreadSearchHit, typed: string, task?: Task): SearchItem => {
  const { title, key } = withoutTaskKey(hit.title, hit, task);
  const snippet = hit.snippet ? searchSnippet(hit.snippet, typed.split(/\s+/).filter(Boolean), 120) : undefined;
  return { key: `chat:${hit.threadId}`, group: "Chats", title: title || "Untitled chat", detail: [task?.key ?? key, snippet].filter(Boolean).join(" · ") || undefined, ...(key && { words: [key] }), at: ms(hit.updatedAt), found: typed,
    target: { place: { place: "chat", id: hit.threadId, ...(hit.messageId && { messageId: hit.messageId }) } } };
};

type Store = Pick<ReturnType<typeof useHelmStore.getState>, "threads" | "tasks" | "projects" | "matters" | "call" | "callSystem">;
let made: Made = { apps: [], automations: [], clips: [] };

/** Everything Helm has. Apps, automations and clips are asked for each time; one that doesn't answer stays as it was. */
export async function searchItems(store: Store): Promise<SearchItem[]> {
  const [apps, automations, clips] = await Promise.all([
    store.callSystem("studio.list", {}).then(({ items }) => items, () => made.apps),
    store.callSystem("automations.list", {}).then(({ items }) => items, () => made.automations),
    store.callSystem("clips.list", {}).then((found) => found.clips, () => made.clips),
  ]);
  made = { apps, automations, clips };
  return helmItems(store, made);
}

/** What only helmd can find: words inside chats, finished tasks, older memory. */
export async function searchHelmd({ call, threads, tasks: known }: Pick<Store, "call" | "threads" | "tasks">, typed: string): Promise<SearchItem[]> {
  const hidden = new Set(threads.filter((thread) => thread.handoff || thread.kind === "system_internal").map((thread) => thread.id));
  const [chats, tasks, matters] = await Promise.all([
    call("threads.search", { query: typed, limit: 12 }).then(({ items }) => items.filter((hit) => !hidden.has(hit.threadId)).map((hit) => hitItem(hit, typed, known.find((task) => task.id === hit.taskId))), () => []),
    call("tasks.list", { query: typed, limit: 12 }).then(({ items }) => items.map((task) => ({ ...taskItem(task, task.threadId ? [task.threadId] : []), found: typed })), () => []),
    call("memory.matters.search", { query: typed, limit: 8 }).then((found) => found.matters.map((matter) => ({ ...matterItem(matter), found: typed })), () => []),
  ]);
  return [...tasks, ...chats, ...matters];
}
