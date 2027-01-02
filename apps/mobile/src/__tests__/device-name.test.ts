import { afterEach, describe, expect, test } from "bun:test";
import { resetNative } from "./helpers/native-mocks";
import { PROTOCOL_VERSION } from "@helm/protocol";

const { friendlyPhoneName, getPhoneDeviceName, looksLikeModelCode, resetPhoneClientIdForTests, setDeviceInfoForTests } = await import("../lib/device-name");
const { HubJoin } = await import("../lib/hub-join");
const { PodClient } = await import("../lib/pod-client");

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetNative();
  resetPhoneClientIdForTests();
  setDeviceInfoForTests(undefined);
});

describe("friendlyPhoneName", () => {
  test("uses the name the person gave the device when it is recognisable", () => {
    expect(friendlyPhoneName({ deviceName: "Alex's Phone", brand: "OnePlus", modelName: "OnePlus 13" })).toBe("Alex's Phone");
    expect(friendlyPhoneName({ deviceName: "Work Pixel", brand: "google", modelName: "Pixel 9" })).toBe("Work Pixel");
  });

  test("replaces bare model codes like CPH2581 or SM-S928B with maker and model in words", () => {
    expect(looksLikeModelCode("CPH2581")).toBe(true);
    expect(looksLikeModelCode("SM-S928B")).toBe(true);
    expect(looksLikeModelCode("iPhone17,1")).toBe(true);
    expect(looksLikeModelCode("Pixel 9")).toBe(false);

    expect(friendlyPhoneName({ deviceName: "CPH2581", brand: "OnePlus", modelName: "OnePlus 13" })).toBe("OnePlus 13");
    expect(friendlyPhoneName({ deviceName: "CPH2581", manufacturer: "OnePlus", modelName: "CPH2581" })).toBe("OnePlus CPH2581");
    expect(friendlyPhoneName({ deviceName: "SM-S928B", manufacturer: "samsung", modelName: "Galaxy S24 Ultra" })).toBe("Samsung Galaxy S24 Ultra");
  });

  test("uses iPhone model name on iOS 16+ when deviceName is generic 'iPhone'", () => {
    expect(friendlyPhoneName({ deviceName: "iPhone", brand: "Apple", modelName: "iPhone 16 Pro", platformOs: "ios" })).toBe("iPhone 16 Pro");
    expect(friendlyPhoneName({ deviceName: "", brand: "google", modelName: "Pixel 9 Pro" })).toBe("Google Pixel 9 Pro");
    expect(friendlyPhoneName({})).toBe("Phone");
  });
});

describe("HubJoin and startup self-report for previously joined phones", () => {
  test("HubJoin sends kind: 'phone' and clientId on accept", async () => {
    const sent: { url: string; body: unknown }[] = [];
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const url = String(input);
      sent.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.endsWith("/api/invites/accept")) {
        return Response.json({ hubUrl: "https://hub.example.com", email: "sam@example.com", name: "Sam", apiKey: { key: "hk_phone_1" } });
      }
      return Response.json({ pod: { proxyUrl: "https://hub.example.com/pods/me" } });
    }) as unknown as typeof fetch;

    const join = new HubJoin("https://hub.example.com/join#tok_01234567890123456789");
    const proof = "a".repeat(64);
    await join.join("OnePlus 13", { clientId: "mob_test_1", clientProof: proof });
    expect(sent[0]).toMatchObject({
      url: "https://hub.example.com/api/invites/accept",
      body: { token: "tok_01234567890123456789", deviceName: "OnePlus 13", kind: "phone", clientId: "mob_test_1", clientProof: proof },
    });
  });

  test("previously Hub-joined phone reports kind: 'phone' and recognisable name on its next start", async () => {
    setDeviceInfoForTests(() => ({
      deviceName: "CPH2581",
      brand: "OnePlus",
      manufacturer: "OnePlus",
      modelName: "OnePlus 13",
      platformOs: "android",
    }));
    expect(getPhoneDeviceName()).toBe("OnePlus 13");

    const patches: { url: string; auth: string | null; body: unknown }[] = [];
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/me/keys/current") && init?.method === "PATCH") {
        patches.push({
          url,
          auth: new Headers(init.headers).get("authorization"),
          body: init.body ? JSON.parse(String(init.body)) : undefined,
        });
        return Response.json({ key: { id: "key_1", label: "OnePlus 13", deviceKind: "phone" } });
      }
      if (url.endsWith("/pods/me/api/rpc")) {
        const req = JSON.parse(String(init?.body ?? "{}")) as { id: string; method: string };
        if (req.method === "system.health") {
          return Response.json({
            id: req.id,
            ok: true,
            result: { ok: true, podId: "pod_01C1D000000000000000000001", version: "0.2.26", protocolVersion: PROTOCOL_VERSION, uptimeSec: 60 },
          });
        }
        return Response.json({ id: req.id, ok: false, error: { code: "not_found", message: "unused in test" } });
      }
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const pod = new PodClient();
    await pod.addPod("https://hub.example.com/pods/me", "hk_existing_phone_key", "hub.example.com", true);
    pod.start();
    try {
      for (let i = 0; i < 30 && patches.length === 0; i++) await Bun.sleep(15);
      expect(patches).toHaveLength(1);
      expect(patches[0]).toMatchObject({
        url: "https://hub.example.com/api/me/keys/current",
        auth: "Bearer hk_existing_phone_key",
        body: { kind: "phone", label: "OnePlus 13", auto: true },
      });
      expect(typeof (patches[0]!.body as { clientId?: unknown }).clientId).toBe("string");
      expect((patches[0]!.body as { clientProof?: unknown }).clientProof).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      pod.stop();
    }
  });
});
