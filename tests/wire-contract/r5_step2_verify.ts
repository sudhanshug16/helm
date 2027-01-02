/**
 * Round 5 Step 2 verification gate:
 * 1. Mesh peer pairing (`mesh.ticket.create` -> `mesh.add_peer({ pairCode })` -> `mesh.status` -> `mesh.sync` ops + encrypted secrets -> `mesh.remove_peer`)
 * 2. Updates (`system.update_check` + `system.update_apply` with SHA-256 verification and tamper rejection against mock release server)
 * 3. Diagnostics (`system.diagnostics`, `system.diagnostics_bundle`) + integration settings (`integrations.github.*`, `integrations.t3_code.*`)
 * 4. `/app` static bundle (redirect, index.html, MIME, SPA fallback, traversal reject)
 * 5. Desktop routes (`/api/desktop/status`, `/api/desktop/call`, `/api/desktop/shown`)
 * 6. Android routes (`POST /api/events/android` disabled vs enabled, `GET /api/events/android/commands` 204)
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startHelmd } from "./harness.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BLOOD_BIN = join(REPO_ROOT, "packages/helmd-blood/target/helmd-blood");

async function main() {
  const scratch = mkdtempSync(join(tmpdir(), "helm-r5-step2-"));
  const webDir = join(scratch, "web");
  mkdirSync(join(webDir, "assets"), { recursive: true });
  writeFileSync(join(webDir, "index.html"), "<!doctype html><title>Helm Web</title>");
  writeFileSync(join(webDir, "assets", "app.js"), "console.log('helm');");

  // Local mock GitHub Releases server for `system.update_check` / `system.update_apply`
  const binaryPayload = Buffer.from("#!/bin/sh\necho helmd-9.9.9\n", "utf8");
  const goodSha = createHash("sha256").update(binaryPayload).digest("hex");
  let tamperChecksum = false;

  const mockGh = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const base = `http://127.0.0.1:${mockGh.port}`;
      if (url.pathname === "/repos/sudhanshug16/helm/releases/latest") {
        return Response.json({
          tag_name: "v9.9.9",
          assets: [
            { name: "helmd-darwin-arm64", browser_download_url: `${base}/dl/helmd-darwin-arm64` },
            { name: "SHA256SUMS.txt", browser_download_url: `${base}/dl/SHA256SUMS.txt` },
          ],
        });
      }
      if (url.pathname === "/dl/helmd-darwin-arm64") {
        return new Response(binaryPayload, { status: 200 });
      }
      if (url.pathname === "/dl/SHA256SUMS.txt") {
        const hash = tamperChecksum ? "0".repeat(64) : goodSha;
        return new Response(`${hash}  helmd-darwin-arm64\n`, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const podA = await startHelmd({
    cmdOverride: [BLOOD_BIN, "--alone"],
    extraEnv: {
      HELM_WEB_DIR: webDir,
      HELM_UPDATE_API_BASE: `http://127.0.0.1:${mockGh.port}`,
      HELM_BLOOD_DISABLE_BG: "1",
    },
  });
  const podB = await startHelmd({
    cmdOverride: [BLOOD_BIN, "--alone"],
    extraEnv: {
      HELM_BLOOD_DISABLE_BG: "1",
    },
  });

  try {
    // 1. Mesh peer pairing + bidirectional op & encrypted secret sync
    await podA.rpc("projects.create", { name: "Mesh Project A" });
    await podA.rpc("secrets.set", { name: "shared_mesh_key", value: "top-secret-42" });
    const tkt = await podA.rpc<{ code: string }>("mesh.ticket.create", { kind: "computer" });
    assert.ok(tkt.code.startsWith("helm-pair:"), "ticket code starts with helm-pair:");

    const added = await podB.rpc<{ ok: boolean; peerUrl: string; meshTokenChanged: boolean; syncedOps: { pulled: number; pushed: number } }>(
      "mesh.add_peer",
      { pairCode: tkt.code },
    );
    assert.equal(added.ok, true);
    assert.equal(added.peerUrl, podA.baseUrl);
    assert.equal(added.meshTokenChanged, true);
    assert.ok(added.syncedOps.pulled >= 1, `expected pulled ops >= 1, got ${added.syncedOps.pulled}`);

    // Pod B should now have Pod A's project AND encrypted secret!
    const bProjs = await podB.rpc<{ projects: Array<{ name: string }> }>("projects.list", {});
    assert.ok(bProjs.projects.some((p) => p.name === "Mesh Project A"), "Pod B replicated project via mesh.add_peer");
    const bSecs = await podB.rpc<{ names: string[] }>("secrets.list", {});
    assert.ok(bSecs.names.includes("shared_mesh_key"), "Pod B synced encrypted secret via mesh.add_peer");

    // Reverse sync: write on Pod B, call mesh.sync on Pod B -> Pod A receives it!
    await podB.rpc("projects.create", { name: "Mesh Project B" });
    await podB.rpc("mesh.sync", {});
    const aProjs = await podA.rpc<{ projects: Array<{ name: string }> }>("projects.list", {});
    assert.ok(aProjs.projects.some((p) => p.name === "Mesh Project B"), "Pod A received project pushed from Pod B");

    const bStatus = await podB.rpc<{ peers: Array<{ url: string }> }>("mesh.status", {});
    assert.equal(bStatus.peers.length, 1);
    assert.equal(bStatus.peers[0]!.url, podA.baseUrl);

    const rem = await podB.rpc<{ ok: boolean; removed: boolean }>("mesh.remove_peer", { url: podA.baseUrl });
    assert.equal(rem.removed, true);

    // 2. Updates: check + verified apply + tampered checksum rejection
    const chk = await podA.rpc<{ latestVersion: string; pods: Array<{ updateAvailable: boolean; phase: string }> }>(
      "system.update_check",
      {},
    );
    assert.equal(chk.latestVersion, "9.9.9");
    assert.equal(chk.pods[0]!.updateAvailable, true);
    assert.equal(chk.pods[0]!.phase, "available");

    const appOk = await podA.rpc<{ ok: boolean; applied: boolean; verified: boolean; stagedPath: string }>(
      "system.update_apply",
      {},
    );
    assert.equal(appOk.applied, true);
    assert.equal(appOk.verified, true);
    assert.deepEqual(readFileSync(appOk.stagedPath), binaryPayload, "staged update binary matches downloaded asset");

    tamperChecksum = true;
    const rawTamper = await podA.rpcRaw("system.update_apply", {});
    assert.equal(rawTamper.body.ok, false, "tampered SHA-256 must fail update_apply");
    assert.match(String(rawTamper.body.error?.message ?? ""), /checksum/i);

    // 3. Diagnostics & Integration settings
    const diag = await podA.rpc<{ ok: boolean; db: { projects: number; opCount: number }; secretsCount: number }>(
      "system.diagnostics",
      {},
    );
    assert.equal(diag.ok, true);
    assert.ok(diag.db.projects >= 2);
    assert.ok(diag.secretsCount >= 1);
    const bundle = await podA.rpc<{ generatedAt: string; diagnostics: { ok: boolean } }>("system.diagnostics_bundle", {});
    assert.equal(bundle.diagnostics.ok, true);

    const ghSet = await podA.rpc<{ config: { enabled: boolean }; status: { hasPat: boolean } }>(
      "integrations.github.set",
      { config: { enabled: true, pollIntervalSec: 60 }, pat: "ghp_test_token_123" },
    );
    assert.equal(ghSet.config.enabled, true);
    assert.equal(ghSet.status.hasPat, true);
    const t3Set = await podA.rpc<{ config: { enabled: boolean; url: string } }>(
      "integrations.t3_code.set",
      { config: { enabled: true, url: "http://127.0.0.1:9999" } },
    );
    assert.equal(t3Set.config.enabled, true);

    // 4. `/app` static bundle
    const rRedirect = await fetch(`${podA.baseUrl}/app`, { redirect: "manual" });
    assert.equal(rRedirect.status, 302);
    assert.equal(rRedirect.headers.get("location"), "/app/");

    const rIndex = await fetch(`${podA.baseUrl}/app/`);
    assert.equal(rIndex.status, 200);
    assert.match(await rIndex.text(), /Helm Web/);

    const rJs = await fetch(`${podA.baseUrl}/app/assets/app.js`);
    assert.equal(rJs.status, 200);
    assert.match(rJs.headers.get("content-type") ?? "", /javascript/);

    const rSpa = await fetch(`${podA.baseUrl}/app/chats/thr_123`);
    assert.equal(rSpa.status, 200);
    assert.match(await rSpa.text(), /Helm Web/);

    const rTrav = await fetch(`${podA.baseUrl}/app/..%2Fsecret`);
    assert.ok(rTrav.status === 400 || rTrav.status === 404, `expected 400/404 for traversal, got ${rTrav.status}`);

    // 5. Desktop routes
    const dStat = await fetch(`${podA.baseUrl}/api/desktop/status`, {
      headers: { authorization: `Bearer ${podA.ownerToken}` },
    });
    assert.equal(dStat.status, 200);
    assert.equal((await dStat.json() as { connected: boolean }).connected, false);

    const dCallBadOrig = await fetch(`${podA.baseUrl}/api/desktop/call`, {
      method: "POST",
      headers: { authorization: `Bearer ${podA.ownerToken}`, origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ method: "ping" }),
    });
    assert.equal(dCallBadOrig.status, 403);

    const dCallOkOrig = await fetch(`${podA.baseUrl}/api/desktop/call`, {
      method: "POST",
      headers: { authorization: `Bearer ${podA.ownerToken}`, origin: podA.baseUrl, "content-type": "application/json" },
      body: JSON.stringify({ method: "ping" }),
    });
    assert.equal(dCallOkOrig.status, 503);

    const dShown = await fetch(`${podA.baseUrl}/api/desktop/shown`, {
      method: "POST",
      headers: { authorization: `Bearer ${podA.ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "req_1" }),
    });
    assert.equal(dShown.status, 200);

    // 6. Android routes
    const aDisabled = await fetch(`${podA.baseUrl}/api/events/android`, {
      method: "POST",
      headers: { authorization: `Bearer ${podA.ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ type: "notification_received", app: "com.chat", text: "hi" }),
    });
    assert.equal(aDisabled.status, 403);

    await podA.rpc("connectors.upsert", { kind: "android", name: "Android", enabled: true, config: {} });
    const aEnabled = await fetch(`${podA.baseUrl}/api/events/android`, {
      method: "POST",
      headers: { authorization: `Bearer ${podA.ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ type: "notification_received", app: "com.chat", text: "hi" }),
    });
    assert.equal(aEnabled.status, 202);

    const aCmds = await fetch(`${podA.baseUrl}/api/events/android/commands`, {
      headers: { authorization: `Bearer ${podA.ownerToken}` },
    });
    assert.equal(aCmds.status, 204);

    console.log(JSON.stringify({
      ok: true,
      meshPairAndBidirectionalSync: true,
      updatesCheckApplyAndTamperReject: true,
      diagnosticsAndIntegrations: true,
      appStaticBundleAndTraversalGuard: true,
      desktopAndAndroidRoutes: true,
    }, null, 2));
  } finally {
    await podA.stop();
    await podB.stop();
    mockGh.stop(true);
    rmSync(scratch, { recursive: true, force: true });
  }
}

await main();
