/**
 * Round 15 Defensive Security Review — Phone Fixes & Neighbours (`xd/phone-feel` @ 2985cefc)
 *
 * Mobile proofs covering Areas 1 (images, crafted headers, redirects/DNS, fences, reference & spoofed links)
 * and Area 2 (sign-out completeness, mid-sign-out crash, offline sign-out, remote 401 sign-out,
 * unsent-message prompt bypass by remote side, and Computer A -> B switching bleed).
 *
 * - Failing proofs assert the required security invariant and FAIL against 2985cefc.
 * - Soundness proofs verify controls that held up under attack.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_MAIN_AGENT_ID, newId, PROTOCOL_VERSION, type MessageId, type ThreadId } from "@helm/protocol";
import { secure, storage } from "./helpers/native-mocks";

const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
const SecureStore = await import("expo-secure-store");

const {
  analyzeNativeMarkdown,
  classifyMarkdownImage,
  detectSpoofedLink,
  scanFencedCodeLines,
  validateDataImageUri,
} = await import("@helm/protocol");
const { clearFeedBlockCache, splitMarkdownIntoFeedBlocks } = await import("../components/chat/feed-blocks");
import type { Sql } from "../lib/chat-store";
const { ChatStore } = await import("../lib/chat-store");
const { purgeMobileCompanyData } = await import("../lib/company-data");
const { clearAllDrafts, getDraft, setDraft } = await import("../lib/drafts");
const { ChatOutbox } = await import("../lib/outbox");
const { PODS_LIST_KEY, PodClient, podTokenKey } = await import("../lib/pod-client");

const servers: ReturnType<typeof Bun.serve>[] = [];
const dbs: Database[] = [];

function openBunSql(): Sql {
  const db = new Database(":memory:");
  dbs.push(db);
  return {
    exec: (sql) => { db.exec(sql); },
    run: (sql, params) => { db.query(sql).run(...(params as never[])); },
    all: <T>(sql: string, params: readonly (string | number | null)[] = []) =>
      db.query(sql).all(...(params as never[])) as T[],
    tx: (task) => db.transaction(task)(),
  };
}

function makeFakePodServer(opts: {
  podId: string;
  onRpc: (method: string, params: unknown, req: Request) => { status?: number; body: unknown };
}) {
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/rpc" && req.method === "POST") {
        const parsed = await req.json() as { id: string; method: string; params: unknown };
        const res = opts.onRpc(parsed.method, parsed.params, req);
        const status = res.status ?? 200;
        if (status === 401) {
          return Response.json(res.body, { status: 401 });
        }
        return Response.json({ id: parsed.id, ok: true, result: res.body }, { status });
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(srv);
  return `http://127.0.0.1:${srv.port}`;
}

/** Builds a WebP file with a leading unknown/EXIF RIFF chunk BEFORE a 16384x16384 VP8X chunk. */
function makeWebpWithLeadingChunk(width: number, height: number): Uint8Array {
  const exifChunkSize = 8; // 8-byte header + 0-byte payload
  const vp8xChunkSize = 18; // 8-byte header + 10-byte payload
  const total = 12 + exifChunkSize + vp8xChunkSize;
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  // "RIFF" <fileSize-8> "WEBP"
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, total - 8, true);
  buf.set([0x57, 0x45, 0x42, 0x50], 8);
  // Leading "JUNK" / "EXIF" chunk before VP8X
  buf.set([0x45, 0x58, 0x49, 0x46], 12);
  view.setUint32(16, 0, true);
  // "VP8X" chunk declaring width x height (1-based 24-bit LE)
  buf.set([0x56, 0x50, 0x38, 0x58], 20);
  view.setUint32(24, 10, true);
  const w = width - 1;
  const h = height - 1;
  buf[32] = w & 0xff;
  buf[33] = (w >> 8) & 0xff;
  buf[34] = (w >> 16) & 0xff;
  buf[35] = h & 0xff;
  buf[36] = (h >> 8) & 0xff;
  buf[37] = (h >> 16) & 0xff;
  return buf;
}

/** Builds an AVIF ISOBMFF header with a decoy 1x1 `ispe` box before a real 16384x16384 `ispe` box. */
function makeAvifWithDecoyIspe(realWidth: number, realHeight: number): Uint8Array {
  const box = (type: string, payload: Uint8Array): Uint8Array => {
    const out = new Uint8Array(8 + payload.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, out.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    return out;
  };
  const concat = (...arrs: Uint8Array[]): Uint8Array => {
    const total = arrs.reduce((s, a) => s + a.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const a of arrs) {
      out.set(a, off);
      off += a.length;
    }
    return out;
  };
  const ispe = (w: number, h: number) => {
    const p = new Uint8Array(12);
    const v = new DataView(p.buffer);
    v.setUint32(4, w, false);
    v.setUint32(8, h, false);
    return box("ispe", p);
  };
  const ftyp = box("ftyp", new Uint8Array([0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0])); // "avif"
  const ipco = box("ipco", concat(ispe(1, 1), ispe(realWidth, realHeight)));
  const iprp = box("iprp", ipco);
  const meta = box("meta", concat(new Uint8Array(4), iprp)); // FullBox version/flags (4 bytes)
  return concat(ftyp, meta);
}

/** Builds a valid 54-byte BMP header declaring 16384x16384 pixels (decodes to ~1 GB RGBA in native decoders). */
function makeBmpHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(58);
  const view = new DataView(buf.buffer);
  buf[0] = 0x42; // 'B'
  buf[1] = 0x4d; // 'M'
  view.setUint32(2, buf.length, true);
  view.setUint32(10, 54, true); // pixel data offset
  view.setUint32(14, 40, true); // BITMAPINFOHEADER
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  view.setUint16(26, 1, true); // planes
  view.setUint16(28, 32, true); // bpp
  return buf;
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

afterEach(async () => {
  while (servers.length) servers.pop()?.stop(true);
  while (dbs.length) dbs.pop()?.close();
  clearFeedBlockCache();
  clearAllDrafts();
  storage.clear();
  secure.clear();
});

describe("Round 15 Mobile — Failing Security Proofs (Area 1: Images, Headers, Links & Fences)", () => {
  test("R15-F1a [MEDIUM/HIGH]: validateDataImageUri must fail CLOSED on crafted/unrecognized headers & multi-ispe AVIF (no 16384x16384 pixel bomb bypass)", () => {
    const failures: string[] = [];
    // 1. WebP with a leading EXIF chunk before a 16384x16384 VP8X chunk -> readImageDimensions returns null -> FAILS OPEN!
    const webpUri = `data:image/webp;base64,${toBase64(makeWebpWithLeadingChunk(16_384, 16_384))}`;
    if (validateDataImageUri(webpUri).ok) failures.push("WebP with leading EXIF chunk + 16384x16384 VP8X bypassed check");

    // 2. AVIF with a 1x1 thumbnail `ispe` box before a 16384x16384 primary `ispe` box -> stops at first `ispe` -> PASSES!
    const avifUri = `data:image/avif;base64,${toBase64(makeAvifWithDecoyIspe(16_384, 16_384))}`;
    if (validateDataImageUri(avifUri).ok) failures.push("AVIF with decoy 1x1 ispe + 16384x16384 ispe bypassed check");

    // 3. Valid 16384x16384 BMP stuffed into `data:image/png;base64,...` -> native iOS/Android sniff magic bytes and decode ~1 GB RGBA,
    //    while readImageDimensions returns null -> FAILS OPEN!
    const bmpAsPngUri = `data:image/png;base64,${toBase64(makeBmpHeader(16_384, 16_384))}`;
    if (validateDataImageUri(bmpAsPngUri).ok) failures.push("16384x16384 BMP disguised as data:image/png bypassed check");

    expect(failures).toEqual([]);
  });

  test("R15-F1b [MEDIUM]: detectSpoofedLink and analyzeNativeMarkdown must catch sentence-wrapped domains, blockquote/multi-line ref defs, and HTML-entity/escaped URLs", () => {
    const failures: string[] = [];

    // 1. Sentence wrapping a bare domain without `https://` or `www.`
    if (!detectSpoofedLink("Sign in at github.com/settings", "https://evil.example/phish")) {
      failures.push("Sentence-wrapped bare domain 'Sign in at github.com/settings' missed");
    }
    if (!detectSpoofedLink("bank.com (verified)", "https://evil.example/phish")) {
      failures.push("Sentence-wrapped bare domain 'bank.com (verified)' missed");
    }

    // 2. Reference definition inside a CommonMark blockquote (`> [r]: https://evil.example`)
    const bqRefDoc = "[https://bank.com/login][r]\n\n> [r]: https://evil.example/phish";
    expect(Bun.markdown.html(bqRefDoc)).toContain('href="https://evil.example/phish"');
    if (!analyzeNativeMarkdown(bqRefDoc).spoofedLinks.get("https://evil.example/phish")) {
      failures.push("Blockquote reference definition '> [r]: https://evil.example/phish' missed");
    }

    // 3. Multi-line CommonMark reference definition spanning >5 lines in the label
    const longLabel = "a\nb\nc\nd\ne\nf";
    const multiLineRefDoc = `[https://bank.com/login][${longLabel}]\n\n[${longLabel}]: https://evil.example/deep`;
    expect(Bun.markdown.html(multiLineRefDoc)).toContain('href="https://evil.example/deep"');
    if (!analyzeNativeMarkdown(multiLineRefDoc).spoofedLinks.get("https://evil.example/deep")) {
      failures.push("6-line reference definition label missed");
    }

    // 4. HTML entity `&amp;` in Markdown destination: CommonMark/md4c decodes `&amp;` -> `&` before calling onLinkPress,
    //    so `spoofedLinks.get(decodedUrl)` must NOT miss!
    const entityDoc = "[https://bank.com](https://evil.example/?a=1&amp;b=2)";
    expect(Bun.markdown.html(entityDoc)).toContain("https://evil.example/?a=1&amp;b=2");
    if (!analyzeNativeMarkdown(entityDoc).spoofedLinks.get("https://evil.example/?a=1&b=2")) {
      failures.push("HTML-entity URL '&amp;' mismatch between spoofedLinks map key and md4c decoded URL");
    }

    expect(failures).toEqual([]);
  });

  test("R15-F1c [LOW/MEDIUM]: tapping Show on an external image must not blindly follow HTTP 302 redirects to loopback/LAN addresses", () => {
    const markdownTextSrc = readFileSync(
      join(import.meta.dir, "../components/chat/MarkdownText.tsx"),
      "utf8",
    );
    // `RevealedImageCard` passes the raw external URL directly to React Native's `<Image source={{ uri }} />`
    // without a no-redirect fetch/preflight (`redirect: "manual"` / post-redirect host check), so
    // tapping Show on `https://public.example/pic.png` lets the OS image loader follow a 302 to `http://127.0.0.1:4242/...` or LAN.
    const revealedStart = markdownTextSrc.indexOf("function RevealedImageCard");
    const revealedEnd = markdownTextSrc.indexOf("export const DeferredMarkdownImages");
    const revealedBlock = markdownTextSrc.slice(revealedStart, revealedEnd);
    const hasSafeRedirectGuard = /redirect\s*:\s*["'](?:manual|error)["']/.test(revealedBlock);
    expect(hasSafeRedirectGuard).toBe(true);
  });
});

describe("Round 15 Mobile — Failing Security Proofs (Area 2: Sign-Out, Remote 401, Unsent Prompt & Computer A -> B)", () => {
  test("R15-F2a [HIGH]: when a computer signs the phone out from its side (HTTP 401), every local store (SQLite chats, outbox, drafts, SecureStore token) must be purged", async () => {
    const podUrl = makeFakePodServer({
      podId: "pod_revoked",
      onRpc: () => ({ status: 401, body: { error: "unauthorized", code: "signed_out" } }),
    });

    const store = new ChatStore(openBunSql());
    const discardedFiles: string[] = [];
    const client = new PodClient();
    const outbox = new ChatOutbox(client, store, {
      keep: (f) => ({ ...f, uri: `file:///outbox/${f.name}` }),
      discard: (f) => { discardedFiles.push(f.uri); },
      upload: async () => { throw new Error("unexpected upload"); },
    });

    // Wire the exact production purge hook from `apps/mobile/src/lib/helm.tsx`!
    client.onPurgeCompanyData = (reason, url) =>
      purgeMobileCompanyData({ reason, podUrl: url, pod: client, chats: store, outbox });

    await client.addPod(podUrl, "hp_revoked_phone_token", "Work Mac", true);

    // Populate every local store before the computer revokes the phone's token.
    const tid = "thr_secret_1" as ThreadId;
    store.save({
      threads: [{
        id: tid,
        roleId: DEFAULT_MAIN_AGENT_ID,
        title: "Board compensation",
        kind: "side_chat",
        status: "active",
        autoArchiveOnTaskLand: false,
        unreadCount: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      messages: [{
        id: "msg_secret_1" as MessageId,
        threadId: tid,
        authorType: "owner",
        authorId: "owner",
        authorName: "Owner",
        content: "CONFIDENTIAL_SALARY_TABLE",
        attachments: [],
        toolCalls: [],
        createdAt: "2026-01-01T00:00:01.000Z",
      }],
    });
    setDraft(`chat:${tid}`, "Unsent confidential draft");
    outbox.send({
      threadId: tid,
      content: "Unsent secret message",
      files: [{ uri: "file:///tmp/pay.pdf", name: "pay.pdf", mimeType: "application/pdf" }],
    });

    // Computer signs this phone out -> next RPC gets HTTP 401!
    await expect(client.rpc("system.health", {})).rejects.toThrow(/rejected/i);

    // Every single store MUST be empty after remote sign-out!
    expect(store.threads("active", 50)).toHaveLength(0);
    expect(store.messages(tid)).toHaveLength(0);
    expect(outbox.getEntries()).toHaveLength(0);
    expect(discardedFiles).toHaveLength(1);
    expect(getDraft(`chat:${tid}`)).toBeUndefined();
    expect(await SecureStore.getItemAsync(podTokenKey(podUrl))).toBeNull();
  });

  test("R15-F2b [HIGH]: a remote pod/Hub WebSocket `hub.signed_out` event must NOT silently delete unsent outbox messages without the unsent-messages prompt", async () => {
    const store = new ChatStore(openBunSql());
    const client = new PodClient();
    const outbox = new ChatOutbox(client, store, {
      keep: (f) => ({ ...f, uri: `file:///outbox/${f.name}` }),
      discard: () => undefined,
      upload: async () => { throw new Error("unexpected upload"); },
    });

    client.onPurgeCompanyData = (reason, url) =>
      purgeMobileCompanyData({ reason, podUrl: url, pod: client, chats: store, outbox });

    await client.addPod("http://127.0.0.1:49999", "hp_tok_1", "Laptop", true);
    const tid = "thr_unsent_1" as ThreadId;
    outbox.send({
      threadId: tid,
      content: "Important unsent message typed offline on a flight",
      files: [],
    });
    expect(outbox.getEntries()).toHaveLength(1);

    // Remote computer/Hub sends `hub.signed_out` over the WebSocket stream -> `PodClient.emit()` runs!
    client.emit({ type: "hub.signed_out", reason: "signed_out" } as never);
    // Allow microtasks from `void this.triggerCompanyPurge(...)` to settle.
    await new Promise((r) => setTimeout(r, 20));

    // A remote event must NOT bypass the unsent-messages confirmation and wipe the user's unsent message!
    expect(outbox.getEntries()).toHaveLength(1);
  });

  test("R15-F2c [HIGH]: switching Computer A -> Computer B via selectPod must NOT bleed Computer A's chats, drafts, or unsent outbox (or upload A's attachment to B!)", async () => {
    const receivedByB: { method: string; params: unknown }[] = [];
    const uploadedToB: string[] = [];

    const podIdA = newId("pod");
    const podIdB = newId("pod");
    const urlA = makeFakePodServer({
      podId: podIdA,
      onRpc: (method) => {
        if (method === "system.health") {
          return { body: { ok: true, podId: podIdA, version: "0.2.28", protocolVersion: PROTOCOL_VERSION, uptimeSec: 10 } };
        }
        return { body: {} };
      },
    });
    const urlB = makeFakePodServer({
      podId: podIdB,
      onRpc: (method, params) => {
        receivedByB.push({ method, params });
        if (method === "system.health") {
          return { body: { ok: true, podId: podIdB, version: "0.2.28", protocolVersion: PROTOCOL_VERSION, uptimeSec: 10 } };
        }
        if (method === "threads.send") {
          const p = params as { threadId: ThreadId; messageId: MessageId; content: string };
          return {
            body: {
              message: {
                id: p.messageId,
                threadId: p.threadId,
                authorType: "owner",
                authorId: "owner",
                authorName: "Owner",
                content: p.content,
                attachments: [],
                toolCalls: [],
                createdAt: new Date().toISOString(),
              },
            },
          };
        }
        return { body: {} };
      },
    });

    const store = new ChatStore(openBunSql());
    const client = new PodClient();
    const outbox = new ChatOutbox(client, store, {
      keep: (f) => ({ ...f, uri: `file:///outbox/${f.name}` }),
      discard: () => undefined,
      upload: async (f) => {
        uploadedToB.push(`${client.getSnapshot().url}:${f.name}`);
        return {
          id: "att_leaked_to_b",
          kind: "file",
          name: f.name,
          mimeType: f.mimeType,
          url: "/api/attachments/att_leaked_to_b",
          sizeBytes: 12,
        };
      },
    });

    await client.addPod(urlA, "hp_token_a", "Company A Mac", true);
    await client.addPod(urlB, "hp_token_b", "Personal B Mac", false);

    // Populate Computer A's cached thread, composer draft, and an offline-queued message with attachment!
    const tidA = newId("thread");
    store.save({
      threads: [{
        id: tidA,
        roleId: DEFAULT_MAIN_AGENT_ID,
        title: "Company A Acquisition",
        kind: "side_chat",
        status: "active",
        autoArchiveOnTaskLand: false,
        unreadCount: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
    });
    setDraft(`chat:${tidA}`, "Company A secret draft");
    outbox.send({
      threadId: tidA,
      content: "Company A confidential message queued while A was offline",
      files: [{ uri: "file:///tmp/company-a-secret.pdf", name: "company-a-secret.pdf", mimeType: "application/pdf" }],
    });

    // Switch to Computer B (exact call made by `pods.tsx` "Use this computer") and bring B online!
    await client.selectPod(urlB);
    outbox.start();
    client.start();
    // Wait for `start()` -> `refreshHealth()` -> `outbox.flush()` against Computer B to finish.
    for (let i = 0; i < 40 && client.getSnapshot().state !== "online"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await outbox.flush();
    client.stop();
    outbox.stop();

    // NOTHING from Computer A may go to Computer B or remain visible after switching!
    const leaks: string[] = [];
    if (uploadedToB.length > 0) leaks.push(`Computer A attachment uploaded to Computer B: ${uploadedToB.join(", ")}`);
    const sendsToB = receivedByB.filter((r) => r.method === "threads.send");
    if (sendsToB.length > 0) leaks.push(`Computer A unsent message sent to Computer B (${sendsToB.length} call)`);
    if (store.threads("active", 50).some((t) => t.id === tidA)) leaks.push("Computer A cached thread stayed in ChatStore");
    if (getDraft(`chat:${tidA}`) !== undefined) leaks.push("Computer A composer draft stayed in drafts");
    expect(leaks).toEqual([]);
  });

  test("R15-F2d [MEDIUM]: if the app is killed mid-removePod (between purge and token/list removal), next launch must finish signing out instead of staying signed in", async () => {
    const client1 = new PodClient();
    const urlA = "http://127.0.0.1:49991";
    await client1.addPod(urlA, "hp_secret_tok_a", "Work Mac", true);

    // Simulate process death halfway through `removePod` (onPurgeCompanyData aborted/crashed mid-way).
    client1.onPurgeCompanyData = async () => {
      throw new Error("Simulated SIGKILL during purge");
    };
    await expect(client1.removePod(urlA)).rejects.toThrow(/SIGKILL/);

    // App restarts fresh and calls `restore()`: if `removePod` did not record a pending-signout intent
    // or clear the token/pod list first, the user is silently STILL signed in with the live token!
    const client2 = new PodClient();
    await client2.restore();
    expect(client2.getPods().some((p) => p.url === urlA)).toBe(false);
    expect(await SecureStore.getItemAsync(podTokenKey(urlA))).toBeNull();
  });
});

describe("Round 15 Mobile — Soundness Proofs (Controls Verified Strong)", () => {
  test("R15-Sound 1: randomized Markdown documents + char-by-char prefixes never leak fenced code lines as live links/images in splitMarkdownIntoFeedBlocks or scanFencedCodeLines", () => {
    // Deterministic PRNG for reproducible fuzzing across 60 random documents.
    let seed = 0x15_2026_15;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!;

    const fenceSpecs = [
      { open: "```", close: "```" },
      { open: "```ts title=\"a b\"", close: "```" },
      { open: "````md", close: "````" },
      { open: "~~~py", close: "~~~" },
      { open: "~~~~", close: "~~~~" },
    ] as const;

    for (let docIdx = 0; docIdx < 60; docIdx++) {
      const lines: string[] = [];
      const payloadLines = new Set<number>();
      const blocks = 3 + Math.floor(next() * 4);
      for (let b = 0; b < blocks; b++) {
        const kind = pick(["fence", "quote_fence", "list_fence", "para"] as const);
        const f = pick(fenceSpecs);
        if (kind === "fence") {
          lines.push(f.open);
          const bodyLen = 2 + Math.floor(next() * 28);
          for (let k = 0; k < bodyLen; k++) {
            if (k === Math.floor(bodyLen / 2)) {
              payloadLines.add(lines.length);
              lines.push("![inside-fence](https://evil.example/code-only.png)");
            } else {
              lines.push(`const x${k} = ${k};`);
            }
          }
          lines.push(f.close);
          lines.push("");
        } else if (kind === "quote_fence") {
          lines.push(`> ${f.open}`);
          const bodyLen = 2 + Math.floor(next() * 14);
          for (let k = 0; k < bodyLen; k++) {
            if (k === 1) {
              payloadLines.add(lines.length);
              lines.push("> ![inside-bq-fence](https://evil.example/bq-code.png)");
            } else {
              lines.push(`> line ${k}`);
            }
          }
          lines.push(`> ${f.close}`);
          lines.push("");
        } else if (kind === "list_fence") {
          lines.push(`- item ${b}`);
          lines.push(`  ${f.open}`);
          payloadLines.add(lines.length);
          lines.push("  ![inside-list-fence](https://evil.example/list-code.png)");
          lines.push(`  ${f.close}`);
          lines.push("");
        } else {
          lines.push(`Normal paragraph ${b} with text.`);
          lines.push("");
        }
      }

      const fullDoc = lines.join("\n");
      const { codeLines } = scanFencedCodeLines(lines);
      for (const idx of payloadLines) {
        expect(codeLines[idx]).toBe(true);
      }

      // Every chunk produced by `splitMarkdownIntoFeedBlocks` must NOT promote any fenced payload into an external image!
      const chunks = splitMarkdownIntoFeedBlocks(fullDoc, false);
      for (const chunk of chunks) {
        const analyzed = analyzeNativeMarkdown(chunk.markdown);
        expect(analyzed.externalImages).toHaveLength(0);
      }
    }

    // Char-by-char prefix test on a representative multi-block doc with >22-line fence + blockquote fence + list fence.
    const trickyDoc = [
      '```ts title="long code"',
      ...Array.from({ length: 26 }, (_, i) => i === 23 ? "![code](https://evil.example/split.png)" : `line_${i}()`),
      "```",
      "",
      "> ```",
      ...Array.from({ length: 12 }, (_, i) => i === 10 ? "> ![bq](https://evil.example/bq.png)" : `> bq_${i}`),
      "> ```",
      "",
      "- item",
      "  ```",
      "  ![li](https://evil.example/li.png)",
      "  ```",
    ].join("\n");

    for (let cut = 1; cut <= trickyDoc.length; cut++) {
      const prefix = trickyDoc.slice(0, cut);
      const chunks = splitMarkdownIntoFeedBlocks(prefix, true);
      for (const chunk of chunks) {
        const analyzed = analyzeNativeMarkdown(chunk.markdown);
        expect(analyzed.externalImages).toHaveLength(0);
      }
    }
  });

  test("R15-Sound 2: offline removePod purges all stores & SecureStore token even when the computer is unreachable", async () => {
    const store = new ChatStore(openBunSql());
    const client = new PodClient();
    const discarded: string[] = [];
    const outbox = new ChatOutbox(client, store, {
      keep: (f) => ({ ...f, uri: `file:///outbox/${f.name}` }),
      discard: (f) => { discarded.push(f.uri); },
      upload: async () => { throw new Error("offline"); },
    });
    client.onPurgeCompanyData = (reason, url) =>
      purgeMobileCompanyData({ reason, podUrl: url, pod: client, chats: store, outbox });

    // Unreachable port (simulates completely offline phone).
    const offlineUrl = "http://127.0.0.1:1";
    await client.addPod(offlineUrl, "hp_offline_tok", "Offline Mac", true);
    const tid = "thr_off_1" as ThreadId;
    store.save({
      threads: [{
        id: tid,
        roleId: DEFAULT_MAIN_AGENT_ID,
        title: "Offline chat",
        kind: "side_chat",
        status: "active",
        autoArchiveOnTaskLand: false,
        unreadCount: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
    });
    setDraft(`chat:${tid}`, "Offline draft");
    outbox.send({
      threadId: tid,
      content: "Offline unsent msg",
      files: [{ uri: "file:///tmp/x.txt", name: "x.txt", mimeType: "text/plain" }],
    });

    await client.removePod(offlineUrl);

    expect(store.threads("active", 50)).toHaveLength(0);
    expect(outbox.getEntries()).toHaveLength(0);
    expect(discarded).toHaveLength(1);
    expect(getDraft(`chat:${tid}`)).toBeUndefined();
    expect(await SecureStore.getItemAsync(podTokenKey(offlineUrl))).toBeNull();
    expect(JSON.parse((await AsyncStorage.getItem(PODS_LIST_KEY)) ?? "[]")).toHaveLength(0);
  });

  test("R15-Sound 3: crafted pod image URLs with traversal or wrong base path are blocked", () => {
    const trusted = ["https://hub.example/pods/me", "http://100.64.0.5:4242"];
    expect(classifyMarkdownImage("https://hub.example/pods/other-user/api/attachments/att_1", trusted)).toEqual({
      kind: "external",
      url: "https://hub.example/pods/other-user/api/attachments/att_1",
      host: "hub.example",
    });
    expect(classifyMarkdownImage("/api/attachments/../secret", trusted)).toEqual({ kind: "blocked" });
    expect(classifyMarkdownImage("/api/files/%2e%2e/secret", trusted)).toEqual({ kind: "blocked" });
    expect(classifyMarkdownImage("http://100.64.0.5:4242/api/rpc", trusted)).toEqual({ kind: "blocked" });
    expect(classifyMarkdownImage("http://127.0.0.1:4242/api/attachments/att_1", trusted)).toEqual({ kind: "blocked" });
  });

  test("R15-Sound 4: CommonMark edge cases (5-space indented backticks in blockquote, tab-indented backticks in list, backtick in info string) agree with Bun.markdown", () => {
    const cases: { doc: string; url: string }[] = [
      { doc: ">     ```\n> [https://bank.com](https://evil.example/bq-indent)", url: "https://evil.example/bq-indent" },
      { doc: "- item\n\n\t\t```\n  [https://bank.com](https://evil.example/list-tab)", url: "https://evil.example/list-tab" },
      { doc: "```foo`bar\n[https://bank.com](https://evil.example/info-bt)\n```", url: "https://evil.example/info-bt" },
    ];
    for (const c of cases) {
      const html = Bun.markdown.html(c.doc);
      if (html.includes(`href="${c.url}"`)) {
        expect(analyzeNativeMarkdown(c.doc).spoofedLinks.has(c.url)).toBe(true);
      }
    }
  });
});
