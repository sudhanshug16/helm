import { mkdtempSync, rmSync } from "node:fs";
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
export async function startHub(email: string, opts: { maxClipBytes?: number } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "helm-hub-e2e-"));
  const hub = createHubServer({ dataDir, env: {}, log: () => {}, ...opts });
  hub.listen(0);
  const memberKey = await makeMember(hub, { email });
  const stop = async () => { await hub.close(); rmSync(dataDir, { recursive: true, force: true }); };
  return { hub, memberKey, stop };
}
