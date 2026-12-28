import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubMeshDirectoryResponseSchema } from "@helm/protocol";
import { createHubServer } from "../server";

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function createUser(hubUrl: string, adminKey: string, email: string, name: string): Promise<string> {
  const res = await fetch(`${hubUrl}/api/admin/users`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
    body: JSON.stringify({ email, name }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { apiKey: { key: string } };
  return body.apiKey.key;
}

describe("Helm Hub automatic account-scoped mesh directory", () => {
  test("adopts first pod's mesh token, returns peers per account, isolates users, and supports delete", async () => {
    const hub = createHubServer({ dataDir: tempDir("helm-hub-mesh-"), dbPath: ":memory:" });
    const srv = hub.listen(0, "127.0.0.1");
    cleanups.push(() => hub.close());
    const hubUrl = `http://127.0.0.1:${srv.port}`;

    const keyAlice = await createUser(hubUrl, hub.adminKey, "alice@example.com", "Alice");
    const keyBob = await createUser(hubUrl, hub.adminKey, "bob@example.com", "Bob");

    const announce = async (key: string, payload: Record<string, unknown>) =>
      fetch(`${hubUrl}/api/mesh/announce`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });

    // First pod announces with its existing meshToken -> Hub adopts it as Alice's canonical token.
    const r1 = await announce(keyAlice, {
      podId: "pod_01ALICEMAC",
      podName: "alice-mba.local",
      advertiseUrl: "http://100.64.0.10:4242",
      tailscaleIp: "100.64.0.10",
      os: "macos",
      arch: "arm64",
      version: "0.1.141",
      currentMeshToken: "existing-alice-mesh-token-1234",
    });
    expect(r1.status).toBe(200);
    const d1 = HubMeshDirectoryResponseSchema.parse(await r1.json());
    expect(d1.meshToken).toBe("existing-alice-mesh-token-1234");
    expect(d1.peers).toHaveLength(1);
    expect(d1.peers[0]).toMatchObject({ podId: "pod_01ALICEMAC", podName: "alice-mba.local", advertiseUrl: "http://100.64.0.10:4242" });

    // Second pod on Alice's account announces with a different random token -> receives Alice's canonical token + both peers.
    const r2 = await announce(keyAlice, {
      podId: "pod_01JALEBI",
      podName: "jalebi",
      advertiseUrl: "http://100.64.0.20:4242",
      tailscaleIp: "100.64.0.20",
      os: "linux",
      arch: "x64",
      version: "0.1.141",
      currentMeshToken: "different-random-token-9999",
    });
    expect(r2.status).toBe(200);
    const d2 = HubMeshDirectoryResponseSchema.parse(await r2.json());
    expect(d2.meshToken).toBe("existing-alice-mesh-token-1234");
    expect(d2.peers.map((p) => p.podId).sort()).toEqual(["pod_01ALICEMAC", "pod_01JALEBI"]);

    // Bob's account gets an independent meshToken and never sees Alice's peers.
    const rBob = await announce(keyBob, {
      podId: "pod_01BOBBOX",
      podName: "bob-box",
      advertiseUrl: "http://100.64.0.99:4242",
    });
    expect(rBob.status).toBe(200);
    const dBob = HubMeshDirectoryResponseSchema.parse(await rBob.json());
    expect(dBob.meshToken).not.toBe(d1.meshToken);
    expect(dBob.meshToken.startsWith("hmt_")).toBe(true);
    expect(dBob.peers.map((p) => p.podId)).toEqual(["pod_01BOBBOX"]);

    // Reject invalid advertiseUrl with path/creds.
    const bad = await announce(keyAlice, {
      podId: "pod_01BAD",
      podName: "bad",
      advertiseUrl: "http://100.64.0.10:4242/extra/path",
    });
    expect(bad.status).toBe(400);

    // GET /api/mesh/peers and DELETE /api/mesh/peers/:podId stay scoped to Alice.
    const del = await fetch(`${hubUrl}/api/mesh/peers/pod_01ALICEMAC`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${keyAlice}` },
    });
    expect(del.status).toBe(200);
    const listed = await fetch(`${hubUrl}/api/mesh/peers`, {
      headers: { authorization: `Bearer ${keyAlice}` },
    });
    const dList = HubMeshDirectoryResponseSchema.parse(await listed.json());
    expect(dList.peers.map((p) => p.podId)).toEqual(["pod_01JALEBI"]);
  });
});
