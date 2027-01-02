import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { auditRouteAndRpcCompleteness, ROUTE_ACCESS_TABLE, RPC_ACCESS_TABLE, type ExpectedAccess } from "./access-matrix";
import { assertWireSnapshot, startHelmd, type SpawnedHelmd, type WireCaller } from "./harness";

let helmd: SpawnedHelmd;

beforeAll(async () => {
  helmd = await startHelmd();
  await helmd.pairDevice("phone", "Contract Phone");
  await helmd.pairDevice("computer", "Contract Laptop");
});

afterAll(async () => {
  if (helmd) await helmd.stop();
});

describe("Wave 0 / Group 1: Health, Pairing, and Complete Access Matrix", () => {
  test("completeness gate: every HTTP/WS route and every RPC method is in the contract table", () => {
    const audit = auditRouteAndRpcCompleteness();
    expect(audit.missingRoutes).toEqual([]);
    expect(audit.extraRoutes).toEqual([]);
    expect(audit.missingRpcs).toEqual([]);
    expect(audit.extraRpcs).toEqual([]);
    expect(Object.keys(ROUTE_ACCESS_TABLE).length).toBeGreaterThanOrEqual(37);
    expect(Object.keys(RPC_ACCESS_TABLE).length).toBeGreaterThanOrEqual(200);
  });

  test("GET /health and GET /api/health return minimal shape unauthenticated and full shape for owner", async () => {
    const rUnauth1 = await helmd.http("GET", "/health", { caller: "none" });
    expect(rUnauth1.status).toBe(200);
    const bodyUnauth1 = (await rUnauth1.json()) as Record<string, unknown>;
    expect(bodyUnauth1.ok).toBe(true);
    expect(bodyUnauth1.service).toBe("helmd");
    expect(bodyUnauth1.peers).toBeUndefined();
    expect(bodyUnauth1.runs).toBeUndefined();
    assertWireSnapshot("health_unauth", bodyUnauth1);

    const rUnauth2 = await helmd.http("GET", "/api/health", { caller: "none" });
    expect(rUnauth2.status).toBe(200);
    const bodyUnauth2 = (await rUnauth2.json()) as Record<string, unknown>;
    expect(bodyUnauth2.service).toBe("helmd");
    expect(bodyUnauth2.peers).toBeUndefined();

    const rOwner = await helmd.http("GET", "/api/health", { caller: "owner" });
    expect(rOwner.status).toBe(200);
    const bodyOwner = (await rOwner.json()) as Record<string, unknown>;
    expect(bodyOwner.ok).toBe(true);
    expect(bodyOwner.activeRuns).toBe(0);
    expect(bodyOwner.activeJobs).toBe(0);
    expect(Array.isArray(bodyOwner.listen)).toBe(true);
    expect(Array.isArray(bodyOwner.pods)).toBe(true);
    assertWireSnapshot("health_owner", bodyOwner);

    const rpcHealth = await helmd.rpc<Record<string, unknown>>("system.health", {}, { caller: "owner" });
    expect(rpcHealth.ok).toBe(true);
    assertWireSnapshot("rpc_system_health", rpcHealth);
  });

  test("pairing lifecycle: ticket create, status, exchange, replay rejection, wrong origin/content-type, device remove", async () => {
    // Reject cross-origin and non-JSON before ticket check
    const badOrigin = await helmd.http("POST", "/api/pair/exchange", {
      caller: "none",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ ticket: "bogus", deviceName: "Evil", kind: "phone" }),
    });
    expect(badOrigin.status).toBe(403);

    const badMime = await helmd.http("POST", "/api/pair/exchange", {
      caller: "none",
      headers: { "content-type": "text/plain" },
      body: "not-json",
    });
    expect(badMime.status).toBe(415);

    // Create ticket for a temporary phone
    const created = await helmd.rpc<{ code: string; ticketId: string }>("mesh.ticket.create", {
      kind: "phone",
    });
    expect(created.code.startsWith("helm-pair:")).toBe(true);
    const b64 = created.code.replace(/^helm-pair:/, "").replace(/-/g, "+").replace(/_/g, "/");
    const rawTicket = (JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as { ticket: string }).ticket;

    const statusBefore = await helmd.rpc<{ status: string }>("mesh.ticket.status", { ticketId: created.ticketId });
    expect(statusBefore.status).toBe("pending");

    const ex = await helmd.http("POST", "/api/pair/exchange", {
      caller: "none",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticket: rawTicket, deviceName: "Temp Phone", kind: "phone" }),
    });
    expect(ex.status).toBe(201);
    const paired = (await ex.json()) as { deviceId: string; token: string; kind: string; meshToken?: string };
    expect(paired.kind).toBe("phone");
    expect(paired.meshToken).toBeUndefined(); // phones NEVER receive meshToken
    assertWireSnapshot("pair_exchange_phone", paired);

    // Replay of used ticket must fail (409 or 401/410)
    const replay = await helmd.http("POST", "/api/pair/exchange", {
      caller: "none",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticket: rawTicket, deviceName: "Temp Phone 2", kind: "phone" }),
    });
    expect(replay.status).toBeGreaterThanOrEqual(400);
    expect(replay.status).toBeLessThan(500);

    // Device appears in list for owner, forbidden for phone
    const listOwner = await helmd.rpc<{ devices: Array<{ id: string }> }>("mesh.devices.list");
    expect(listOwner.devices.some((d) => d.id === paired.deviceId)).toBe(true);

    const listPhone = await helmd.rpcRaw("mesh.devices.list", {}, { token: paired.token });
    expect(listPhone.body.ok).toBe(false);
    expect(listPhone.body.error?.code).toBe("forbidden");

    // Phone self-rename allowed; renaming another device forbidden (release-28 rule)
    const renameSelf = await helmd.rpc<{ ok: boolean; updated: boolean; devices: Array<{ id: string; name: string }> }>(
      "mesh.devices.rename",
      { id: "self", name: "Renamed Temp Phone" },
      { token: paired.token },
    );
    expect(renameSelf.ok).toBe(true);
    expect(renameSelf.updated).toBe(true);
    expect(renameSelf.devices.some((d) => d.id === paired.deviceId && d.name === "Renamed Temp Phone")).toBe(true);

    const renameOther = await helmd.rpcRaw(
      "mesh.devices.rename",
      { id: helmd.computerDeviceId, name: "Hijacked" },
      { token: paired.token },
    );
    expect(renameOther.body.ok).toBe(false);
    expect(renameOther.body.error?.code).toBe("forbidden");

    // Phone cannot remove a DIFFERENT device, but CAN remove itself
    const rmOther = await helmd.rpcRaw("mesh.devices.remove", { id: helmd.computerDeviceId }, { token: paired.token });
    expect(rmOther.body.ok).toBe(false);
    expect(rmOther.body.error?.code).toBe("forbidden");

    const rmSelf = await helmd.rpc<{ removed: boolean }>("mesh.devices.remove", { id: paired.deviceId }, { token: paired.token });
    expect(rmSelf.removed).toBe(true);

    // Revoked phone token is rejected immediately
    const afterRevoke = await helmd.rpcRaw("system.health", {}, { token: paired.token });
    expect(afterRevoke.status).toBe(401);
  });

  test("live wire access check across ALL 39 HTTP and WebSocket routes for owner, computer, phone, agent, no_key", async () => {
    const callers: Array<{ key: keyof typeof ROUTE_ACCESS_TABLE[string]; wire: WireCaller }> = [
      { key: "owner", wire: "owner" },
      { key: "computer", wire: "computer" },
      { key: "phone", wire: "phone" },
      { key: "agent", wire: "agent" },
      { key: "no_key", wire: "none" },
    ];

    for (const [routeKey, policy] of Object.entries(ROUTE_ACCESS_TABLE)) {
      const space = routeKey.indexOf(" ");
      const verb = routeKey.slice(0, space);
      const path = policy.probePath!;

      if (verb === "WS") {
        for (const c of callers) {
          const expected = policy[c.key] as ExpectedAccess;
          const res = await helmd.http("GET", path, {
            caller: c.wire,
            headers: path === "/ws/desktop" && c.wire === "agent" ? { origin: "https://evil.example" } : {},
          });
          if (expected === "401") {
            expect(res.status, `${routeKey} as ${c.key}`).toBe(401);
          } else if (expected === "403") {
            expect(res.status, `${routeKey} as ${c.key}`).toBe(403);
          } else if (expected === "allow") {
            // Non-WS HTTP GET against an authenticated WS endpoint returns 426 Upgrade Required (past auth!)
            expect(res.status, `${routeKey} as ${c.key}`).toBe(426);
          } else if (expected === "frame_auth") {
            // Without upgrade header on loopback (no forbidden origin), passes origin gate -> 426 (or 403 for bad origin)
            expect([403, 426], `${routeKey} as ${c.key}`).toContain(res.status);
          }
        }
        continue;
      }

      const httpMethod = verb === "ALL" ? "POST" : verb;
      for (const c of callers) {
        const expected = policy[c.key] as ExpectedAccess;
        const headers: Record<string, string> = {};
        let body: string | undefined;
        if (httpMethod === "POST" || httpMethod === "PUT") {
          headers["content-type"] = "application/json";
          body = "{}";
        }
        // `POST /api/desktop/call` requires own-page Origin header in addition to owner auth.
        if (routeKey === "POST /api/desktop/call" && c.key === "owner") {
          headers.origin = helmd.baseUrl;
        }
        // `POST /api/mesh/*` requires HMAC-SHA256 signature header with meshToken (verified via x-helm-signature).
        if (expected === "mesh" && httpMethod === "POST" && body !== undefined) {
          // First prove unsigned POST is rejected (401)
          const unsignedRes = await helmd.http(httpMethod, path, { caller: c.wire, headers, body });
          expect(unsignedRes.status, `${routeKey} unsigned must be 401`).toBe(401);
          const sig = createHmac("sha256", helmd.meshToken).update(body).digest("hex");
          headers["x-helm-signature"] = `sha256=${sig}`;
        }
        const res = await helmd.http(httpMethod, path, { caller: c.wire, headers, body });
        if (expected === "401") {
          expect(res.status, `${routeKey} as ${c.key}`).toBe(401);
        } else if (expected === "403") {
          expect(res.status, `${routeKey} as ${c.key}`).toBe(403);
        } else if (expected === "allow") {
          // Note: POST /api/desktop/call passes route auth with own Origin, then returns 401/503 from appLink key check
          if (routeKey === "POST /api/desktop/call") {
            expect(res.status, `${routeKey} as ${c.key} with own Origin must pass 403 origin gate`).not.toBe(403);
          } else {
            expect(res.status, `${routeKey} as ${c.key} must not be 401/403`).not.toBe(401);
            expect(res.status, `${routeKey} as ${c.key} must not be 401/403`).not.toBe(403);
          }
        } else if (expected === "mesh") {
          // Owner token (or meshToken) is accepted on /api/mesh/*; must not be 401/403
          expect(res.status, `${routeKey} as ${c.key}`).not.toBe(401);
          expect(res.status, `${routeKey} as ${c.key}`).not.toBe(403);
        } else if (expected === "ticket") {
          expect([400, 401, 404], `${routeKey} as ${c.key}`).toContain(res.status);
        } else if (expected === "oauth_state") {
          expect(res.status, `${routeKey} as ${c.key}`).not.toBe(401);
          expect(res.status, `${routeKey} as ${c.key}`).not.toBe(403);
        } else if (expected === "loopback_proxy") {
          expect([401, 403], `${routeKey} as ${c.key}`).toContain(res.status);
        }
      }
    }
  });

  test("live wire access check across ALL 214 RPC methods for owner, computer, phone, agent, no_key", async () => {
    // 1. Check no_key and agent once on POST /api/rpc + sample across methods (all blocked at HTTP gate -> 401)
    const unauth = await helmd.rpcRaw("system.health", {}, { caller: "none" });
    expect(unauth.status).toBe(401);
    const agentRes = await helmd.rpcRaw("system.health", {}, { caller: "agent" });
    expect(agentRes.status).toBe(401);

    // 2. For EVERY ONE of the 211 RPC methods, verify computer & phone scope enforcement live over /api/rpc!
    // Sending invalid dummy params (`{ __wc_probe__: true }` or `{}` for no-arg) lets us verify the scope check
    // runs BEFORE parameter validation (forbidden methods MUST return `error.code === "forbidden"`,
    // while allowed methods must NEVER return `"forbidden"` or HTTP 401/403).
    // Note: skip destructive/side-effect zero-arg methods for allowed callers (like `power.sleeping`, `browser.stop_all`,
    // `hub.syncNow`, `system.update_check`) by passing invalid non-object params `"__probe__"` so Zod rejects AFTER auth/scope!
    const methods = Object.keys(RPC_ACCESS_TABLE);
    for (const method of methods) {
      const policy = RPC_ACCESS_TABLE[method]!;

      // Phone caller
      const pRes = await helmd.rpcRaw(method, "__wc_invalid_params__", { caller: "phone" });
      expect(pRes.status, `phone ${method}`).toBe(200);
      if (policy.phone === "403") {
        expect(pRes.body.ok, `phone ${method} must be forbidden`).toBe(false);
        expect(pRes.body.error?.code, `phone ${method}`).toBe("forbidden");
      } else {
        expect(pRes.body.error?.code, `phone ${method} must be allowed past scope gate`).not.toBe("forbidden");
        expect(pRes.body.error?.code, `phone ${method} must not be unauthorized`).not.toBe("unauthorized");
      }

      // Computer caller
      const cRes = await helmd.rpcRaw(method, "__wc_invalid_params__", { caller: "computer" });
      expect(cRes.status, `computer ${method}`).toBe(200);
      if (policy.computer === "403") {
        expect(cRes.body.ok, `computer ${method} must be forbidden`).toBe(false);
        expect(cRes.body.error?.code, `computer ${method}`).toBe("forbidden");
      } else {
        expect(cRes.body.error?.code, `computer ${method} must be allowed past scope gate`).not.toBe("forbidden");
        expect(cRes.body.error?.code, `computer ${method} must not be unauthorized`).not.toBe("unauthorized");
      }

      // Owner caller (always allowed past scope gate)
      const oRes = await helmd.rpcRaw(method, "__wc_invalid_params__", { caller: "owner" });
      expect(oRes.status, `owner ${method}`).toBe(200);
      expect(oRes.body.error?.code, `owner ${method} must never be forbidden`).not.toBe("forbidden");
      expect(oRes.body.error?.code, `owner ${method} must never be unauthorized`).not.toBe("unauthorized");
    }
  }, 30_000);
});
