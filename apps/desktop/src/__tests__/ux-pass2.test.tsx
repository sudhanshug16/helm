import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, type AgentId, type AgentRole, type DecisionRequest, type SecretRequest, type Task, type TaskId, type ThreadId } from "@helm/protocol";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { parseAcpArgsDraft } from "../views/ApprovalSettings";
import { SecretRequestCard, secretFieldId, submitSecretValues } from "../components/SecretRequestCard";
import { isTitleEditKey } from "../components/TaskDetailDrawer";
import { BoardView, selectWaitingTaskIds } from "../views/BoardView";
import { sectionMeta } from "../components/CommandPalette";

const src = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

/** SSR renders read zustand's server snapshot (the initial state object), so patch that for render tests. */
function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

const roleId = newId("agent") as AgentId;
const role = { id: roleId, name: "Builder", slug: "builder", kind: "permanent" } as unknown as AgentRole;

const secretRequest = (overrides: Partial<SecretRequest> = {}): SecretRequest => ({
  id: `sreq_${Math.random().toString(36).slice(2, 10)}`, roleId, title: "Connect Linear", reason: "Need a key.",
  delivery: "secretRef", status: "pending", createdAt: "2026-12-08T10:00:00.000Z",
  fields: [{ name: "api_key", label: "API key", secret: true, required: true }],
  ...overrides,
});
const decision = (overrides: Partial<DecisionRequest> = {}): DecisionRequest => ({
  id: newId("decision"), roleId, requesterType: "agent", requesterName: "Builder", actionTool: "github.merge", actionTarget: "helm/helm#1",
  actionDigest: "abcdef123456", riskClass: "code_merge", summary: "Merge PR #1", previewPayload: {}, urgentBypass: false, status: "pending",
  createdAt: "2026-12-08T10:00:00.000Z", ...overrides,
});
const task = (overrides: Partial<Task> = {}): Task => ({
  id: newId("task") as TaskId, key: "T-1", title: "Ship the login fix", description: "", status: "working", priority: "medium", labels: [],
  ownerRoleId: roleId, createdAt: "2026-12-08T09:00:00.000Z", updatedAt: "2026-12-08T09:00:00.000Z", ...overrides,
} as unknown as Task);

function withListView<T>(fn: () => T): T {
  const storage = { getItem: () => "list", setItem: () => {}, removeItem: () => {} };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  try { return fn(); } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous); else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
}

describe("ApprovalSettings custom ACP arguments", () => {
  test("parses plain and quoted args", () => {
    expect(parseAcpArgsDraft("--acp -y")).toEqual({ args: ["--acp", "-y"] });
    expect(parseAcpArgsDraft(`--cwd "/Users/me/My Project" -y`)).toEqual({ args: ["--cwd", "/Users/me/My Project", "-y"] });
    expect(parseAcpArgsDraft("--acp ")).toEqual({ args: ["--acp"] });
  });
  test("an unclosed quote is an error, never a throw", () => {
    expect(() => parseAcpArgsDraft(`--cwd "/Users/me`)).not.toThrow();
    expect(parseAcpArgsDraft(`--cwd "/Users/me`).error).toMatch(/Unclosed double quote/);
    expect(parseAcpArgsDraft(`'oops`).error).toMatch(/Unclosed single quote/);
    expect(parseAcpArgsDraft(`"`).args).toBeUndefined();
  });
  test("blank means no args", () => {
    expect(parseAcpArgsDraft("")).toEqual({});
    expect(parseAcpArgsDraft("   ")).toEqual({});
  });
  test("the field keeps raw text and gates Save / Test on errors", () => {
    const code = src("views/ApprovalSettings.tsx");
    expect(code).toContain("value={acpArgsText}");
    expect(code).not.toMatch(/onChange=\{[^}]*splitArgs\(e\.target\.value\)/);
    expect(code).toMatch(/!!acpArgsError\}/);
    expect(code).toContain("text-xs font-normal text-bad");
  });
});

describe("MemoryView", () => {
  test("has zero whole-store subscriptions", () => {
    expect(src("views/MemoryView.tsx")).not.toMatch(/useHelmStore\(\s*\)/);
  });
  test("editor shows Unsaved + save hint; search fields clear on X / Escape; Trace history is keyboard-visible", () => {
    const code = src("views/MemoryView.tsx");
    expect(code).toContain(`<Pill tone="warn">Unsaved</Pill>`);
    expect(code).toContain("title={`Save (${modKey}S)`}");
    expect(code).toContain(`aria-label="Clear search"`);
    expect(code).toContain(`aria-label="Clear entity filter"`);
    expect(code).toMatch(/opacity-0 group-hover:opacity-100 focus-visible:opacity-100" onClick=\{\(\) => trace/);
  });
});

describe("SecretRequestCard", () => {
  test("field ids are scoped per request", () => {
    const a = secretRequest();
    const b = secretRequest();
    const html = renderToStaticMarkup(<><SecretRequestCard request={a} /><SecretRequestCard request={b} /></>);
    expect(html).toContain(`id="${secretFieldId(a.id, "api_key")}"`);
    expect(html).toContain(`for="${secretFieldId(b.id, "api_key")}"`);
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });
  test("values clear only after a successful submit", async () => {
    const request = secretRequest();
    let cleared = 0;
    useHelmStore.setState({ callSystem: (async () => { throw new Error("pod unreachable"); }) as unknown as HelmState["callSystem"] });
    await expect(submitSecretValues(request, { api_key: "k" }, () => { cleared++; })).rejects.toThrow("pod unreachable");
    expect(cleared).toBe(0);
    useHelmStore.setState({ secretRequests: [request], callSystem: (async () => ({ request })) as unknown as HelmState["callSystem"] });
    await submitSecretValues(request, { api_key: "k" }, () => { cleared++; });
    expect(cleared).toBe(1);
    expect(useHelmStore.getState().secretRequests).toEqual([]);
  });
});

describe("TaskDetailDrawer", () => {
  const code = src("components/TaskDetailDrawer.tsx");
  test("hides native browser views while open", () => {
    expect(code).toContain("useOverlayModal();");
  });
  test("Escape cancels the title edit without saving on blur or closing the drawer", () => {
    expect(code).toMatch(/e\.key === "Escape"\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); skipBlurSave\.current = true; setEditing\(undefined\)/);
    expect(code).toMatch(/onBlur=\{\(\) => \{ if \(skipBlurSave\.current\) \{ skipBlurSave\.current = false; return; \} saveEdit\(\); \}\}/);
    expect(code).toMatch(/const startEdit[^]*?skipBlurSave\.current = false/);
  });
  test("title is a keyboard-editable button; Edit and copy-key affordances", () => {
    expect(isTitleEditKey("Enter")).toBe(true);
    expect(isTitleEditKey("F2")).toBe(true);
    expect(isTitleEditKey("e")).toBe(false);
    expect(code).toContain("group-hover/desc:opacity-100 focus-visible:opacity-100");
    expect(code).toContain("title={`Copy ${taskKey}`}");
    expect(code).toContain("navigator.clipboard.writeText(taskKey)");
  });
});

describe("BoardView", () => {
  test("selectWaitingTaskIds counts waiting active tasks in the current lens as a stable primitive", () => {
    const projectId = newId("project") as Task["projectId"];
    const waiting = task({ key: "T-1" });
    const threadId = newId("thread") as ThreadId;
    const viaThread = task({ key: "T-2", threadId, projectId });
    const idle = task({ key: "T-3" });
    const state = { tasks: [waiting, viaThread, idle], decisions: [decision({ taskId: waiting.id })], secretRequests: [secretRequest({ threadId })], activeProjectId: null };
    const ids = selectWaitingTaskIds(state);
    expect(ids.split(" ").sort()).toEqual([waiting.id, viaThread.id].sort());
    expect(selectWaitingTaskIds(state)).toBe(ids);
    expect(selectWaitingTaskIds({ ...state, activeProjectId: projectId! })).toBe(viaThread.id);
    expect(selectWaitingTaskIds({ ...state, decisions: [], secretRequests: [] })).toBe("");
  });

  test("Waiting quick filter appears only when something waits", () => {
    const waiting = task({ key: "T-1" });
    renderState({ roles: [role], tasks: [waiting, task({ key: "T-2" })], decisions: [decision({ taskId: waiting.id })] });
    const html = renderToStaticMarkup(<BoardView addFocus={0} />);
    expect(html).toMatch(/aria-pressed="false"[^>]*>.*?Waiting<span class="tnum">· (<!-- -->)?1<\/span>/);
    renderState({ decisions: [] });
    expect(renderToStaticMarkup(<BoardView addFocus={0} />)).not.toContain("Waiting<span");
  });

  test("empty filter results collapse into one clear-filters state", () => {
    const code = src("views/BoardView.tsx");
    expect(code).toContain("Clear filters");
    expect(code).toContain("No tasks waiting on you");
    expect(code).toContain("Show all tasks");
    expect(code).toMatch(/const noMatches = filtering && collectionTotal > 0 && ordered\.length === 0/);
  });

  test("list rows show the Running badge", () => {
    const running = task({ key: "T-9", title: "Running chore" });
    renderState({ roles: [role], tasks: [running], runs: [{ id: newId("run"), taskId: running.id, status: "running" } as unknown as HelmState["runs"][number]] });
    const list = withListView(() => renderToStaticMarkup(<BoardView addFocus={0} />));
    const row = list.match(/<button[^>]*data-task="[^"]+"[^]*?<\/button>/)?.[0] ?? "";
    expect(row).toContain("Running chore");
    expect(row).toContain("Running</span>");
  });
});

describe("DecisionCard", () => {
  const code = src("components/DecisionCard.tsx");
  test("shortcut listener binds once per card state", () => {
    expect(code).toContain("}, [shortcuts, pending]);");
    expect(code).toContain("resolveRef.current({ kind: \"approve_once\" })");
  });
  test("Escape closes the allowance form", () => {
    expect(code).toMatch(/event\.key === "Escape"\) \{ event\.preventDefault\(\); event\.stopPropagation\(\); setAllowance\(false\)/);
  });
});

describe("CommandPalette", () => {
  const code = src("components/CommandPalette.tsx");
  test("Agent drawer toggle command and stable hover", () => {
    expect(code).toContain(`title: "Toggle Agent drawer", meta: \`\${modKey}J\``);
    expect(code).toContain("run: () => toggleAgentDrawer()");
    expect(code).toContain("onMouseEnter={() => setSelected(i)}");
    expect(code).not.toContain("onMouseMove");
  });
  test("Inbox meta leads with what's waiting", () => {
    expect(sectionMeta("inbox", 3, 0, "⌘")).toBe("⌘3");
    expect(sectionMeta("inbox", 3, 2, "⌘")).toBe("2 waiting · ⌘3");
    expect(sectionMeta("board", 2, 5, "⌘")).toBe("⌘2");
    expect(sectionMeta("agents", undefined, 5, "⌘")).toBeUndefined();
  });
});

describe("SidebarNav + AgentsView keyboard affordances", () => {
  test("hover-only controls also show on keyboard focus", () => {
    const nav = src("components/SidebarNav.tsx");
    expect(nav).toContain("group-hover/header:opacity-100 focus-visible:opacity-100");
    expect(nav).toContain("opacity-0 group-hover:opacity-100 focus-visible:opacity-100");
    expect(nav).toContain("group-hover:opacity-0 group-focus-within:opacity-0");
    const agents = src("views/AgentsView.tsx");
    expect(agents).toContain("group-hover:opacity-100 group-focus-within:opacity-100");
    expect(agents).toContain("Fork to new chat");
    expect(agents).toContain("useEffect(() => { setTabChoice(null); }, [thread?.id, role?.id]);");
  });
});
