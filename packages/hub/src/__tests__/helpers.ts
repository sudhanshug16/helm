import { expect } from "bun:test";
import type { HubServer } from "../server";

export type Json = Record<string, any>;

export async function call(hub: HubServer, method: string, path: string, init: { key?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.key) headers.authorization = `Bearer ${init.key}`;
  let body: RequestInit["body"];
  if (init.body !== undefined) {
    if (typeof init.body === "string" || init.body instanceof FormData || init.body instanceof Uint8Array) body = init.body as RequestInit["body"];
    else {
      body = JSON.stringify(init.body);
      headers["content-type"] ??= "application/json";
    }
  }
  const res = await hub.fetch(new Request(`http://hub.local${path}`, { method, headers, body }));
  const text = await res.text();
  let json: Json = {};
  try {
    json = JSON.parse(text) as Json;
  } catch {
    // not JSON
  }
  return { status: res.status, json, text, headers: res.headers };
}

export async function createUser(hub: HubServer, email: string, extra: Json = {}) {
  const res = await call(hub, "POST", "/api/admin/users", { key: hub.adminKey, body: { email, ...extra } });
  expect(res.status).toBe(201);
  return { userId: res.json.user.id as string, key: await acceptInvite(hub, res.json.invite.url), res };
}

/** The key that opening an invite link makes, as on the person's own computer. */
export async function acceptInvite(hub: HubServer, url: string, deviceName = "Test device"): Promise<string> {
  const res = await call(hub, "POST", "/api/invites/accept", { body: { token: url.split("#")[1], deviceName } });
  expect(res.status).toBe(201);
  return res.json.apiKey.key as string;
}

/** Event stream response that splits every event mid-line, to exercise the incremental parser. */
export const sse = (events: string[], gapMs = 0) => {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const e of events) {
          const mid = Math.floor(e.length / 2);
          controller.enqueue(enc.encode(e.slice(0, mid)));
          controller.enqueue(enc.encode(e.slice(mid)));
          if (gapMs) await Bun.sleep(gapMs);
        }
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};
