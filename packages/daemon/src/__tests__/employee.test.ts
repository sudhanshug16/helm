/** One person's time at a company, from the invite to the last day. Only Podman, the AI vendor and the `claude` command are not real. */
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACP_DEFAULT_MODEL, helmJoinUri, type HubPerson } from "@helm/protocol";
import { HubJoin } from "../../../../apps/mobile/src/lib/hub-join";
import { createHubServer } from "../../../hub/src/server";
import { startCloudHost } from "./cloud-host";
import { cleanupDirs, startDaemon, until } from "./helpers";
import { fakeVendor, installFakeCli } from "./hub-helper";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const undo of cleanups.splice(0).reverse()) await undo(); });
afterAll(cleanupDirs);

test("an invite, a computer without an AI login, a phone by its code, and a last day on which everything stops", async () => {
  const root = mkdtempSync(join(tmpdir(), "helm-employee-"));
  cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
  const cloud = startCloudHost(root, cleanups);
  /** An answer of the vendor that never ends, while it is held. */
  let hold = false, held = Promise.withResolvers<void>(), vendorHungUp = Promise.withResolvers<void>();
  const hub = createHubServer({
    dataDir: join(root, "hub"), env: {}, log: () => {}, finishAnswersMs: 50,
    fetch: async (req, init) => {
      if (new URL(req.url).hostname === "127.0.0.1") return fetch(req, init);
      if (!hold) return fakeVendor(req);
      held.resolve();
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(": wait\n\n")); }, cancel() { vendorHungUp.resolve(); } }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const url = `http://127.0.0.1:${hub.listen(0).port}`;
  cleanups.push(() => hub.close());
  const ask = async (key: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: res.status, json: await res.json() as any };
  };
  const admin = (method: string, path: string, body?: unknown) => ask(hub.adminKey, method, path, body);

  // The admin gives the company's Claude and a server for containers, and invites Sam.
  const claude = hub.store.createProvider({ slug: "claude", name: "Company Claude", type: "claude" });
  hub.store.createProviderAccount({ providerId: claude.id, label: "seat", email: "seat@acme.test", accountId: "acct", projectId: "proj", accessToken: "oauth_seat", expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  expect((await admin("POST", "/api/admin/cloud/hosts", cloud.host)).status).toBe(201);
  const { json: invited } = await admin("POST", "/api/admin/users", { name: "Sam", email: "sam@acme.test" });
  const samId = invited.user.id as string;

  // Sam opens the link on a computer that is signed in to no AI.
  const [bin, home, log] = [join(root, "bin"), join(root, "home"), join(root, "cli.log")];
  for (const dir of [bin, home]) mkdirSync(dir);
  installFakeCli(bin, "claude");
  const computer = await startDaemon({ env: { PATH: bin, HOME: home, FAKE_CLI_LOG: log, HELM_CLOUD_WORKSPACE_DIR: join(root, "computer") } });
  cleanups.push(() => computer.stop());
  expect(await computer.rpc("hub.invite", { link: invited.invite.url })).toMatchObject({ email: "sam@acme.test", leaves: null });
  expect(await computer.rpc("hub.join", { link: invited.invite.url })).toMatchObject({ connected: true, identity: { email: "sam@acme.test" } });
  expect((await computer.rpc("hub.template.get")).agents).toEqual([{ name: "Company Claude", ready: true, message: "" }]);
  const computerKey = computer.daemon.secrets.resolveRef("secret:hub_api_key")!;

  // A turn runs with the company's Claude, through the Hub, and counts for Sam.
  const { core, runtime } = computer.daemon;
  const helm = core.getRole(core.getDefaultRoleId()!)!;
  core.upsertRole({ id: helm.id, role: { ...helm, modelConfig: { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "claude-acp", acpCwd: root } } });
  const { id: threadId } = core.createThread({ roleId: helm.id, kind: "side_chat", title: "Work" });
  const say = async (content: string) => (await computer.rpc("threads.send", { threadId, content })).runId as string;
  const first = await runtime.waitForRun(await say("hello"));
  expect([first.status, first.error]).toEqual(["completed", undefined]);
  expect(core.threads.transcript(threadId).filter((m) => m.runId === first.id && m.authorType === "agent").map((m) => m.content)).toEqual(["paid by subscription"]);
  const turns = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []).map((line) => JSON.parse(line) as { what: string; env: Record<string, string> }).filter((seen) => seen.what === "turn");
  expect(turns()[0]!.env).toMatchObject({ ANTHROPIC_BASE_URL: `${url}/p/claude`, ANTHROPIC_AUTH_TOKEN: computerKey });
  const sam = async () => ((await admin("GET", "/api/admin/people")).json.people as HubPerson[]).find((person) => person.userId === samId)!;
  await until(async () => (await sam()).requests30d > 0);

  // The phone scans the code, and works through Sam's container.
  const code = (await computer.rpc("hub.devices.invite")).url as string;
  const phone = new HubJoin(helmJoinUri(code));
  expect(await phone.read()).toMatchObject({ email: "sam@acme.test" });
  const pod = await phone.join("Sam's phone");
  expect(pod.url).toBe(`${url}/pods/me`);
  expect((await ask(pod.token, "GET", "/pods/me/health")).json.podId).toBe(cloud.pod()!.daemon.core.podId);
  const live = new WebSocket(`${pod.url.replace("http", "ws")}/ws?token=${pod.token}`);
  await new Promise((resolve, reject) => { live.addEventListener("message", resolve, { once: true }); live.addEventListener("close", reject, { once: true }); });
  const phoneCut = new Promise<number>((resolve) => live.addEventListener("close", (ev) => resolve(ev.code), { once: true }));
  const keys = () => hub.store.activeKeys(samId).map(({ label, kind }) => `${kind}: ${label}`).sort();
  expect(keys()).toEqual(["cloud: cloud-pod-us-east-1", "device: Sam's phone", `device: ${computer.daemon.config.podName}`]);
  const containerKey = hub.store.syncCloud.getCloudPodByUser(samId)!.hubApiKey;
  const unused = (await computer.rpc("hub.devices.invite")).url as string;

  // The last day, in the middle of an answer.
  hold = true;
  const running = await say("a long question");
  await held.promise;
  const told: string[] = [];
  computer.daemon.hub.subscribe(({ event }) => { if (event.type === "hub.signed_out") told.push(event.message); });
  const off = await admin("POST", `/api/admin/users/${samId}/disable`);
  expect([off.status, off.json.containerError]).toEqual([200, undefined]);

  const disabled = "Your Helm Hub account is disabled.";
  await vendorHungUp.promise;
  expect(await runtime.waitForRun(running)).toMatchObject({ status: "failed" });
  expect(await phoneCut).toBe(1008);
  expect([keys(), cloud.pod()]).toEqual([[], undefined]);
  for (const key of [computerKey, pod.token, containerKey]) for (const path of ["/api/me", "/api/sync/key", "/pods/me/health"]) expect(await ask(key, "GET", path)).toMatchObject({ status: 401, json: { code: "account_disabled", error: disabled } });
  await expect(new HubJoin(unused).read()).rejects.toThrow("This invite link is not valid");

  // The computer says why, and keeps what is on it.
  hold = false;
  const asked = turns().length;
  const last = await runtime.waitForRun(await say("one more"));
  expect([last.status, last.error]).toEqual(["failed", expect.stringContaining(disabled)]);
  expect(turns()).toHaveLength(asked);
  await computer.daemon.hubClient.refreshIdentity();
  expect(await computer.rpc("hub.status")).toMatchObject({ connected: false, error: disabled });
  expect(told).toEqual([disabled]);
  expect(core.threads.transcript(threadId).some((m) => m.content === "paid by subscription")).toBe(true);
  expect(await sam()).toMatchObject({ disabled: true, cloudPod: "stopped" });
}, 60_000);
