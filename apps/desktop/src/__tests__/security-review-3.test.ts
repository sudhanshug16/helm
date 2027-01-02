import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Thread } from "@helm/protocol";
import { buildQuickSearchItems, filterQuickSearchItems } from "../lib/quick-search";
import { parsePlaceHash, placeUrl } from "../lib/places-url";
import { QuickSearchModal } from "../components/QuickSearchModal";
import { SecretsPanel } from "../views/SystemIntegrations";
import { useHelmStore } from "../store/useHelmStore";
import { SecretStore } from "../../../../packages/daemon/src/secrets";
import { installDom } from "./helpers/dom";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");

let dom: Awaited<ReturnType<typeof installDom>>;
beforeAll(async () => {
  dom = await installDom();
}, 30_000);
afterEach(async () => {
  await dom.cleanup();
});
afterAll(() => dom?.restore());

describe("Secret sync wording matches reality and offers local-only storage", () => {
  test("ConnectAiCard and SecretsPanel describe Hub secret sync honestly, disclose company server access, and support Only on this computer", async () => {
    const cardSource = readFileSync(
      resolve(REPO_ROOT, "apps/desktop/src/components/ConnectAiCard.tsx"),
      "utf8",
    );
    expect(cardSource).not.toContain("Saved securely on this computer");
    expect(cardSource).toContain("Saved for all your computers (through your Hub)");
    expect(cardSource).toContain("Only on this computer");
    expect(cardSource).toContain("localOnly");

    const secretsSource = readFileSync(
      resolve(REPO_ROOT, "apps/desktop/src/views/SystemIntegrations.tsx"),
      "utf8",
    );
    expect(secretsSource).toContain("Saved for all your computers (through your Hub)");
    expect(secretsSource).toContain("The company server can read synced secrets.");
    expect(secretsSource).toContain("Only on this computer");

    // Render SecretsPanel and verify visible disclosure and local-only checkbox wiring.
    const prevCallSystem = useHelmStore.getState().callSystem;
    const prevNotify = useHelmStore.getState().notify;
    const calls: Array<{ method: string; params: unknown }> = [];
    useHelmStore.setState({
      callSystem: (async (method: string, params: unknown) => {
        calls.push({ method, params });
        if (method === "secrets.list") return { names: ["local_key"], localOnly: ["local_key"] };
        return { ok: true };
      }) as typeof prevCallSystem,
      notify: (() => {}) as typeof prevNotify,
    });
    try {
      await act(async () => {
        await dom.mount(createElement(SecretsPanel));
      });
      const text = document.body.textContent ?? "";
      expect(text).toContain("Saved for all your computers (through your Hub)");
      expect(text).toContain("The company server can read synced secrets.");
      expect(text).toContain("Only on this computer");
    } finally {
      useHelmStore.setState({ callSystem: prevCallSystem, notify: prevNotify });
    }

    // Local-only secrets stay on this computer: never exported to mesh/Hub and never overwritten by remote sync.
    const dir = mkdtempSync(join(tmpdir(), "helm-secret-local-only-"));
    try {
      const file = join(dir, "secrets.json");
      const store = new SecretStore(file, {});
      store.set("anthropic_api_key", "sk-ant-api03-LOCAL-ONLY-12345", { localOnly: true });
      store.set("openai_api_key", "sk-proj-SYNCED-KEY-67890");

      const exported = store.exportSyncState();
      expect(exported.anthropic_api_key).toBeUndefined();
      expect(exported.openai_api_key?.value).toBe("sk-proj-SYNCED-KEY-67890");
      expect(store.localOnlyNames()).toEqual(["anthropic_api_key"]);

      // Persisted across reload, and remote sync cannot overwrite a local-only secret.
      const reloaded = new SecretStore(file, {});
      expect(reloaded.exportSyncState().anthropic_api_key).toBeUndefined();
      reloaded.mergeSyncState({
        anthropic_api_key: { value: "sk-ant-REMOTE-OVERWRITE", updatedAt: Date.now() + 60_000 },
      });
      expect(reloaded.resolveRef("secret:anthropic_api_key")).toBe("sk-ant-api03-LOCAL-ONLY-12345");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Quick Search and URL navigation safety", () => {
  test("Quick Search filters out system_internal threads, URL-encodes places safely, and renders untrusted titles without XSS", async () => {
    const threads: Thread[] = [
      {
        id: "thr_internal_1" as Thread["id"],
        roleId: "agt_1" as Thread["roleId"],
        title: "INTERNAL_SECRET_DRAFT",
        kind: "system_internal",
        status: "active",
        autoArchiveOnTaskLand: false,
        unreadCount: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "thr_normal_1" as Thread["id"],
        roleId: "agt_1" as Thread["roleId"],
        title: '<img src=x onerror="window.__xss=1"> Normal Chat',
        kind: "role_main",
        status: "active",
        autoArchiveOnTaskLand: false,
        unreadCount: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ];

    const items = buildQuickSearchItems(
      { threads, tasks: [], projects: [], triggers: [], matters: [] },
      {
        threadHits: [
          {
            threadId: "thr_internal_1" as Thread["id"],
            title: "INTERNAL_SECRET_DRAFT",
            kind: "system_internal",
            snippet: "secret",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
      },
    );
    expect(items.some((i) => i.title.includes("INTERNAL_SECRET_DRAFT"))).toBe(false);
    expect(filterQuickSearchItems(items, "Normal").length).toBeGreaterThan(0);

    const url = placeUrl("http://helm.localhost:4242", {
      place: "chat",
      id: "thr_1&injected=1#frag",
      messageId: "msg_2?x=1",
    });
    expect(url).not.toContain("&injected=1");
    const parsed = parsePlaceHash("agents", new URL(url).hash);
    expect(parsed).toEqual({
      place: "chat",
      id: "thr_1&injected=1#frag",
      messageId: "msg_2?x=1",
    });

    await act(async () => {
      await dom.mount(
        createElement(QuickSearchModal, {
          onSelect: () => {},
          onClose: () => {},
        }),
      );
    });
    expect((globalThis as Record<string, unknown>).__xss).toBeUndefined();
  });
});
