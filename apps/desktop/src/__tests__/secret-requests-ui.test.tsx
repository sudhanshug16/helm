import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import {
  newId, type AgentId, type AgentRole, type DiagnosticIssue, type HelmStreamEvent, type SecretRequest, type Thread, type ThreadId, type ThreadMessage,
} from "@helm/protocol";
import { applyEvent, snapshot, useHelmStore, type HelmState } from "../store/useHelmStore";
import {
  cancelSecretRequest, missingSecretFields, SecretRequestCard, secretDeliveryCaption, secretSubmitPayload, selectThreadSecretRequests, submitSecretRequest,
} from "../components/SecretRequestCard";
import { ActiveRunBar } from "../components/ActiveRunBar";
import { askAgentToFix, diagnosticsPrompt, DiagnosticsView, HEALTHY_DIAGNOSTICS_TEXT } from "../components/DiagnosticsPanel";
import { SecretRequestsStrip } from "../views/InboxView";
import { textLabel } from "../lib/presentation";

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
  id: `sreq_${Math.random().toString(36).slice(2, 10)}`, roleId, title: "Connect Linear", reason: "I need a Linear API key to file issues.",
  delivery: "secretRef", status: "pending", createdAt: "2026-12-08T10:00:00.000Z",
  fields: [
    { name: "api_key", label: "API key", placeholder: "lin_api_…", secret: true, required: true },
    { name: "workspace", label: "Workspace ID", placeholder: "acme", secret: false, required: false },
  ],
  ...overrides,
});

const receive = (state: HelmState, event: HelmStreamEvent): HelmState => ({ ...state, ...applyEvent(state, event) });

function fakeTransport(handlers: Record<string, (params: never) => unknown>) {
  const calls: { method: string; params: unknown }[] = [];
  const handle = async (method: string, params: unknown) => {
    calls.push({ method, params });
    const handler = handlers[method];
    if (!handler) throw new Error(`method_not_found: ${method}`);
    return handler(params as never);
  };
  useHelmStore.setState({
    call: ((method: string, params: unknown) => handle(method, params)) as unknown as HelmState["call"],
    callSystem: ((method: string, params: unknown) => handle(method, params)) as unknown as HelmState["callSystem"],
  });
  return calls;
}

describe("secret request store wiring", () => {
  test("snapshot hydrates pending secret requests and tolerates pods without the method", async () => {
    const pending = secretRequest();
    const base = {
      "tasks.list": () => ({ items: [] }), "agents.list": () => ({ roles: [role] }),
    } as Record<string, (params: never) => unknown>;
    const calls: { method: string; params: unknown }[] = [];
    const transport = (system: Record<string, (params: never) => unknown>) => ({
      call: async (method: string, params: unknown) => { calls.push({ method, params }); const h = base[method]; if (!h) throw new Error("nope"); return h(params as never); },
      callSystem: async (method: string, params: unknown) => { calls.push({ method, params }); const h = system[method]; if (!h) throw new Error("method_not_found"); return h(params as never); },
      connect: () => {}, close: () => {},
    }) as unknown as Parameters<typeof snapshot>[0];

    const data = await snapshot(transport({
      "secrets.requests.list": () => ({ items: [pending, secretRequest({ status: "submitted" })] }),
    }), new AbortController().signal);
    expect(data.secretRequests).toEqual([pending]);
    expect(calls.find((item) => item.method === "secrets.requests.list")?.params).toEqual({ status: ["pending"] });

    const old = await snapshot(transport({}), new AbortController().signal);
    expect(old.secretRequests).toBeUndefined();
    expect(old.roles).toEqual([role]);
  });

  test("created upserts pending requests and resolved removes them", () => {
    const request = secretRequest();
    let state = receive(initial, { type: "secret_request.created", request });
    expect(state.secretRequests).toEqual([request]);
    state = receive(state, { type: "secret_request.created", request: { ...request, title: "Connect Linear (again)" } });
    expect(state.secretRequests.map((item) => item.title)).toEqual(["Connect Linear (again)"]);
    const other = secretRequest();
    state = receive(state, { type: "secret_request.created", request: other });
    state = receive(state, { type: "secret_request.resolved", request: { ...request, status: "submitted", resolvedAt: "2026-12-08T10:05:00.000Z" } });
    expect(state.secretRequests.map((item) => item.id)).toEqual([other.id]);
    // A replayed resolved frame keeps the same array (no needless re-render).
    const before = state.secretRequests;
    state = receive(state, { type: "secret_request.resolved", request: { ...request, status: "submitted" } });
    expect(state.secretRequests).toBe(before);
    // A created frame for an already-resolved request never shows a card.
    state = receive(state, { type: "secret_request.created", request: { ...other, status: "cancelled" } });
    expect(state.secretRequests).toEqual([]);
  });

  test("disconnect clears pending secret requests", () => {
    useHelmStore.setState({ secretRequests: [secretRequest()] });
    useHelmStore.getState().disconnect();
    expect(useHelmStore.getState().secretRequests).toEqual([]);
  });

  test("thread selector matches the thread or its task, oldest first", () => {
    const threadId = newId("thread") as ThreadId;
    const taskId = newId("task");
    const late = secretRequest({ threadId, createdAt: "2026-12-08T11:00:00.000Z" });
    const early = secretRequest({ taskId, createdAt: "2026-12-08T09:00:00.000Z" });
    const elsewhere = secretRequest({ threadId: newId("thread") as ThreadId });
    const state = { ...initial, secretRequests: [late, early, elsewhere] };
    expect(selectThreadSecretRequests(threadId, taskId)(state).map(({ id }) => id)).toEqual([early.id, late.id]);
    expect(selectThreadSecretRequests(undefined, undefined)(state)).toEqual([]);
  });

  test("the inbox badge counts pending secret requests", () => {
    const source = readFileSync(join(import.meta.dir, "..", "components/AppShell.tsx"), "utf8");
    expect(source).toContain("state.secretRequests.filter((request) => request.status === \"pending\").length");
  });
});

describe("SecretRequestCard", () => {
  const render = (request: SecretRequest) => {
    renderState({ roles: [role] });
    return renderToStaticMarkup(<SecretRequestCard request={request} />);
  };

  test("masks secret fields and shows plain text for non-secret fields", () => {
    const html = render(secretRequest());
    expect(html).toContain("Connect Linear");
    expect(html).toContain("I need a Linear API key to file issues.");
    expect(html).toContain("Builder");
    const input = (name: string) => html.match(new RegExp(`<input[^>]*name="${name}"[^>]*/>`))?.[0] ?? "";
    expect(input("api_key")).toContain('type="password"');
    expect(input("api_key")).toContain('autoComplete="new-password"');
    expect(input("api_key")).toContain('spellCheck="false"');
    expect(input("api_key")).toContain('placeholder="lin_api_…"');
    expect(input("workspace")).toContain('type="text"');
    expect(input("workspace")).toContain('placeholder="acme"');
    expect(html).toContain('aria-label="Show API key"');
    expect(html).not.toContain('aria-label="Show Workspace ID"');
    expect(html).toContain("optional");
    expect(html).toContain("Submit securely");
    expect(html).toContain("Cancel");
    // Required field empty → submit disabled.
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""/);
    expect(html).not.toContain("Open setup page");
  });

  test("shows the setup page button and the delivery-specific caption", () => {
    const html = render(secretRequest({ url: "https://linear.app/settings/api", delivery: "file" }));
    expect(html).toContain("Open setup page");
    expect(html).toContain("Written to a private 0600 temp file on this pod");
    expect(render(secretRequest())).toContain("Saved directly to this pod&#x27;s local secret store as a reference");
    expect(secretDeliveryCaption("secretRef")).toBe("Saved directly to this pod's local secret store as a reference — never sent to the model or written to chat.");
    expect(secretDeliveryCaption("file")).toBe("Written to a private 0600 temp file on this pod — never sent to the model or written to chat.");
  });

  test("submit payload keeps only this card's filled fields", () => {
    const request = secretRequest();
    expect(missingSecretFields(request, {})).toEqual(["api_key"]);
    expect(missingSecretFields(request, { api_key: "   " })).toEqual(["api_key"]);
    expect(missingSecretFields(request, { api_key: "lin_api_123" })).toEqual([]);
    expect(secretSubmitPayload(request, { api_key: "lin_api_123", workspace: "", stray: "x" })).toEqual({ id: request.id, values: { api_key: "lin_api_123" } });
    expect(secretSubmitPayload(request, { api_key: "k", workspace: "acme" })).toEqual({ id: request.id, values: { api_key: "k", workspace: "acme" } });
  });

  test("submit calls the pod, drops the card, toasts, and never keeps values in the store", async () => {
    const request = secretRequest();
    const keep = secretRequest();
    const calls = fakeTransport({ "secrets.requests.submit": () => ({ request: { ...request, status: "submitted" } }) });
    useHelmStore.setState({ secretRequests: [request, keep] });
    await submitSecretRequest(request, { api_key: "lin_api_SECRET" });
    expect(calls).toEqual([{ method: "secrets.requests.submit", params: { id: request.id, values: { api_key: "lin_api_SECRET" } } }]);
    const state = useHelmStore.getState();
    expect(state.secretRequests.map(({ id }) => id)).toEqual([keep.id]);
    expect(state.notices).toEqual(["Credentials submitted securely"]);
    expect(JSON.stringify({ ...state, call: undefined, callSystem: undefined })).not.toContain("lin_api_SECRET");
  });

  test("cancel calls the pod with just the id and drops the card", async () => {
    const request = secretRequest();
    const calls = fakeTransport({ "secrets.requests.cancel": () => ({ request: { ...request, status: "cancelled" } }) });
    useHelmStore.setState({ secretRequests: [request] });
    await cancelSecretRequest(request);
    expect(calls).toEqual([{ method: "secrets.requests.cancel", params: { id: request.id } }]);
    expect(useHelmStore.getState().secretRequests).toEqual([]);
  });

  test("ActiveRunBar renders a thread's secret request even with no live run", () => {
    const threadId = newId("thread") as ThreadId;
    renderState({ roles: [role], secretRequests: [secretRequest({ threadId })] });
    expect(renderToStaticMarkup(<ActiveRunBar threadId={threadId} />)).toContain("Submit securely");
    expect(renderToStaticMarkup(<ActiveRunBar threadId={newId("thread") as ThreadId} />)).toBe("");
  });

  test("Inbox strip lists pending requests with a jump-to-thread link", () => {
    expect(renderToStaticMarkup(<SecretRequestsStrip />)).toBe("");
    renderState({ roles: [role], secretRequests: [secretRequest({ threadId: newId("thread") as ThreadId }), secretRequest({ title: "Connect Stripe" })] });
    const html = renderToStaticMarkup(<SecretRequestsStrip />);
    expect(html).toContain("Secret requests");
    expect(html).toContain("Connect Stripe");
    expect(html.match(/Open thread/g)).toHaveLength(1);
  });

  test("secret values never reach persistent storage", () => {
    const source = readFileSync(join(import.meta.dir, "..", "components/SecretRequestCard.tsx"), "utf8");
    expect(source).not.toMatch(/localStorage|sessionStorage|threads\.send/);
    expect(source).not.toMatch(/useHelmStore\(\s*\)/);
  });
});

describe("DiagnosticsPanel", () => {
  const issues: DiagnosticIssue[] = [
    { kind: "connector_unavailable", target: "slack-main", message: "Slack connector is not connected.", cause: "Token revoked" },
    { kind: "missing_catch_all", target: "routing", message: "No catch-all routing rule." },
  ];
  const noop = () => {};

  test("healthy pods render a compact passing bar with Re-check", () => {
    const html = renderToStaticMarkup(<DiagnosticsView result={{ ok: true, summary: "ok", issues: [] }} busy={false} recheck={noop} askAgent={noop} />);
    expect(html).toContain(HEALTHY_DIAGNOSTICS_TEXT);
    expect(html).toContain("Re-check");
    expect(html).not.toContain("Ask agent to fix");
  });

  test("issues render kind, message, cause, target and the fix button", () => {
    const html = renderToStaticMarkup(<DiagnosticsView result={{ ok: false, summary: "2 problems", issues }} busy={false} recheck={noop} askAgent={noop} />);
    expect(html).toContain("2 issues need attention");
    expect(html).toContain("Slack connector is not connected.");
    expect(html).toContain(textLabel("connector_unavailable"));
    expect(html).toContain("Token revoked");
    expect(html).toContain("slack-main");
    expect(html).toContain("No catch-all routing rule.");
    expect(html).toContain("Re-check");
    expect(html).toContain("Ask agent to fix");
  });

  test("older pods degrade to a quiet note", () => {
    const html = renderToStaticMarkup(<DiagnosticsView error="method_not_found: system.diagnostics" busy={false} recheck={noop} askAgent={noop} />);
    expect(html).toContain("does not report diagnostics yet");
    expect(html).toContain("Re-check");
  });

  test("Ask agent to fix posts a plain-English prompt to the default agent's main thread, wakes it, and opens it", async () => {
    const main = { id: newId("thread") as ThreadId, roleId, kind: "role_main", status: "active", title: "Builder", updatedAt: "2026-12-08T10:00:00.000Z" } as unknown as Thread;
    const calls = fakeTransport({
      "threads.send": (params: { threadId: ThreadId; content: string }) => ({
        message: { id: "message_1", threadId: params.threadId, authorType: "user", authorId: "me", authorName: "Me", content: params.content, attachments: [], toolCalls: [], createdAt: "2026-12-08T10:00:00.000Z" } as unknown as ThreadMessage,
      }),
    });
    useHelmStore.setState({ roles: [role], defaultRoleId: roleId, threads: [main] });
    const threadId = await askAgentToFix(issues);
    expect(threadId).toBe(main.id);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "threads.send", params: { threadId: main.id, wake: true } });
    const content = (calls[0]!.params as { content: string }).content;
    expect(content).toStartWith("Please diagnose and fix these workspace issues:");
    expect(content).toContain("Slack connector is not connected. (target: slack-main) — cause: Token revoked");
    expect(content).toBe(diagnosticsPrompt(issues));
    const state = useHelmStore.getState();
    expect(state.section).toBe("agents");
    expect(state.threadId).toBe(main.id);
    expect(state.messages[main.id]?.[0]?.content).toBe(content);
  });

  test("Ask agent to fix opens a chat when the default agent has no main thread", async () => {
    const created = { id: newId("thread") as ThreadId, roleId, kind: "side_chat", status: "active", title: "Workspace diagnostics", updatedAt: "2026-12-08T10:00:00.000Z" } as unknown as Thread;
    const calls = fakeTransport({
      "threads.create": () => ({ thread: created }),
      "threads.send": (params: { threadId: ThreadId; content: string }) => ({ message: { id: "message_2", threadId: params.threadId, content: params.content, createdAt: "2026-12-08T10:00:00.000Z" } }),
    });
    useHelmStore.setState({ roles: [role], defaultRoleId: roleId });
    expect(await askAgentToFix(issues)).toBe(created.id);
    expect(calls.map(({ method }) => method)).toEqual(["threads.create", "threads.send"]);
    expect(useHelmStore.getState().threads.map(({ id }) => id)).toEqual([created.id]);
  });

  test("Ask agent to fix fails clearly with no agents", async () => {
    fakeTransport({});
    await expect(askAgentToFix(issues)).rejects.toThrow("no default agent");
  });
});
