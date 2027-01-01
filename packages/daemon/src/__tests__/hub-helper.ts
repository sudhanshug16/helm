import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// A real Helm Hub, imported by path so the daemon keeps no package dependency on @helm/hub.
import { createHubServer } from "../../../hub/src/server";

/** Makes a user, who opens the invite: the key of their device. */
export async function makeMember(hub: { ctx: { publicUrl: string }; adminKey: string }, body: { email: string; name?: string; role?: "member" | "admin" }): Promise<string> {
  const post = async (path: string, body: unknown, headers = {}) => (await fetch(`${hub.ctx.publicUrl}${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  })).json() as Promise<any>;
  const { invite } = await post("/api/admin/users", body, { authorization: `Bearer ${hub.adminKey}` });
  return (await post("/api/invites/accept", { token: invite.url.split("#")[1], deviceName: "Test device" })).apiKey.key;
}

/** A real Hub on a free port with one member, whose API key a daemon can connect with. */
export async function startHub(email: string, opts: { maxClipBytes?: number; env?: Record<string, string> } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "helm-hub-e2e-"));
  const hub = createHubServer({ dataDir, env: {}, log: () => {}, ...opts });
  hub.listen(0);
  const memberKey = await makeMember(hub, { email });
  const stop = async () => { await hub.close(); rmSync(dataDir, { recursive: true, force: true }); };
  return { hub, memberKey, stop };
}

const sse = (events: { type: string; [more: string]: unknown }[]) =>
  new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

/** What the vendors behind the Hub answer: which account paid. */
export function fakeVendor(req: Request): Response {
  const key = `${req.headers.get("x-api-key") ?? ""} ${req.headers.get("authorization") ?? ""}`;
  const text = `paid by ${key.includes("sk-") ? "API key" : "subscription"}`;
  const usage = { input_tokens: 1000, output_tokens: 100 };
  const path = new URL(req.url).pathname;
  if (path.includes("messages")) {
    return sse([
      { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], usage } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
      { type: "message_stop" },
    ]);
  }
  if (path.includes("responses")) {
    const item = { type: "message", content: [{ type: "output_text", text }] };
    return sse([{ type: "response.output_item.done", item }, { type: "response.completed", response: { id: "r", model: "gpt-6.3-astra", output: [item], usage } }]);
  }
  return Response.json({ response: { candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100 } } });
}

/** `claude`, `codex` or `gemini` as `fixtures/fake-hub-clis.ts` plays them. */
export function installFakeCli(bin: string, cli: string): void {
  writeFileSync(join(bin, cli), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures", "fake-hub-clis.ts")}" ${cli} "$@"\n`);
  chmodSync(join(bin, cli), 0o755);
}
