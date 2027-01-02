import { EventSource, newId, type AgentRun, type SecretRequest, type Task, type Thread, type ThreadMessage, type ToolCall } from "@helm/protocol";

export const now = () => new Date().toISOString();

export function taskFixture(patch: Partial<Task> = {}): Task {
  return {
    id: newId("task"), key: "T-1", title: "Ship it", description: "", status: "backlog", domain: "engineering",
    priority: "normal", assigneeRoleIds: [], labels: [], createdBy: "owner", createdAt: now(), updatedAt: now(), ...patch,
  };
}

export function inboundEventFixture() {
  return {
    id: newId("event"), dedupeKey: "k", source: EventSource.options[0], connectorId: newId("connector"),
    actorId: "owner", actorName: "Owner", isOwner: true, channelOrRepo: "board", summary: "Task", payload: {},
    receivedAt: now(), status: "pending" as const,
  };
}

export function runFixture(patch: Partial<AgentRun> = {}): AgentRun {
  return {
    id: newId("run"), agentId: newId("agent"), threadId: newId("thread"), podId: newId("pod"), status: "running",
    model: "test", epoch: 1, inputTokens: 0, outputTokens: 0, cachedTokens: 0, estimatedCostUsd: 0, startedAt: now(), ...patch,
  };
}

export function threadFixture(patch: Partial<Thread> = {}): Thread {
  return {
    id: newId("thread"), roleId: newId("agent"), title: "Chat", kind: "side_chat", status: "active",
    autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: now(), updatedAt: now(), ...patch,
  };
}

export function messageFixture(patch: Partial<ThreadMessage> = {}): ThreadMessage {
  return {
    id: newId("message"), threadId: newId("thread"), authorType: "agent", authorId: "agt", authorName: "Helm",
    content: "Done", attachments: [], toolCalls: [], createdAt: now(), ...patch,
  };
}

export function toolCallFixture(patch: Partial<ToolCall> = {}): ToolCall {
  return { id: "call-1", tool: "shell", input: { cmd: "ls" }, status: "running", ...patch };
}

export function secretFixture(patch: Partial<SecretRequest> = {}): SecretRequest {
  return {
    id: `sr-${Math.random().toString(36).slice(2)}`, title: "API key", reason: "Needed", delivery: "secretRef",
    fields: [{ name: "key", label: "Key", secret: true, required: true }], roleId: newId("agent"), status: "pending",
    createdAt: now(), ...patch,
  };
}

export function healthFixture() {
  return { ok: true, podId: newId("pod"), version: "1.0.0", protocolVersion: 1, uptimeSec: 1 };
}

type Handler = (params: unknown, url: string) => unknown;

/** Installs a fake `fetch` answering JSON-RPC by method; records every call. */
export function installRpc(handlers: Record<string, Handler>) {
  const calls: { url: string; method: string; params: unknown; signal?: AbortSignal | null }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as { id: string; method: string; params: unknown };
    calls.push({ url, method: body.method, params: body.params, signal: init?.signal });
    const handler = handlers[body.method];
    if (!handler) return Response.json({ id: body.id, ok: false, error: { code: "not_found", message: `No handler for ${body.method}` } });
    try {
      const result = await handler(body.params, url);
      return Response.json({ id: body.id, ok: true, result });
    } catch (error) {
      return Response.json({ id: body.id, ok: false, error: { code: "internal", message: (error as Error).message } });
    }
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

/** Inert WebSocket so `PodClient.connectStream` never touches the network. */
export class FakeSocket {
  static instances: FakeSocket[] = [];
  sent: string[] = [];
  onmessage?: (message: { data: string }) => void;
  onerror?: () => void;
  onclose?: () => void;
  constructor(
    public url: string,
    public protocols?: string | string[],
    public options?: { headers?: Record<string, string> },
  ) {
    FakeSocket.instances.push(this);
  }
  send(data: string) { this.sent.push(data); }
  close() { this.onclose?.(); }
}
