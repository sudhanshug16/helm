import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// A real Helm Hub, imported by path so the daemon keeps no package dependency on @helm/hub.
import { createHubServer } from "../../../hub/src/server";

/** A real Hub on a free port with one member, whose API key a daemon can connect with. */
export async function startHub(email: string, opts: { maxClipBytes?: number; env?: Record<string, string> } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "helm-hub-e2e-"));
  const hub = createHubServer({ dataDir, env: {}, log: () => {}, ...opts });
  hub.listen(0);
  const created = await fetch(`${hub.ctx.publicUrl}/api/admin/users`, {
    method: "POST",
    headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  const memberKey = ((await created.json()) as { apiKey: { key: string } }).apiKey.key;
  const stop = async () => { await hub.close(); rmSync(dataDir, { recursive: true, force: true }); };
  return { hub, memberKey, stop };
}
