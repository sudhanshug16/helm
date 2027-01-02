import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHAT_DEBUG_MAX_BYTES, ChatDebugSnapshotSchema, type ChatDebugSnapshot } from "@helm/protocol";
import { renderSafeMarkdown } from "../debug-html";
import { negotiateDebugFormat } from "../routes/debug";
import { createHubServer, type HubServer } from "../server";
import { createUser as newUser } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function makeHub(): HubServer {
  const dir = mkdtempSync(join(tmpdir(), "helm-hub-debug-"));
  const hub = createHubServer({ dataDir: dir, publicUrl: "https://hub.test", env: {}, log: () => {} });
  cleanups.push(async () => {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return hub;
}

async function req(hub: HubServer, method: string, path: string, init: { key?: string; body?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.key) headers.authorization = `Bearer ${init.key}`;
  if (init.body) headers["content-type"] ??= "application/json";
  return hub.fetch(new Request(`http://hub.local${path}`, { method, headers, body: init.body }));
}

const createUser = async (hub: HubServer, email: string): Promise<string> => (await newUser(hub, email)).key;

const URI = "helm://chat/thread/thr_01JABCDEFGHJKMNPQRSTVWXYZ0";

function snapshot(over: Partial<ChatDebugSnapshot> = {}): ChatDebugSnapshot {
  return ChatDebugSnapshotSchema.parse({
    version: 1,
    uri: URI,
    target: { kind: "thread", threadId: "thr_01JABCDEFGHJKMNPQRSTVWXYZ0" },
    title: "Checkout <script>alert(1)</script> bug",
    generatedAt: "2026-12-12T10:00:00.000Z",
    helm: { version: "0.9.0", podId: "pod_1" },
    messages: [
      { id: "m1", at: "2026-12-12T09:59:00.000Z", authorType: "owner", authorName: "Owner", content: "use key sk-live-abcdefghijklmnopqrstuvwxyz and </pre><img src=x onerror=alert(1)>" },
    ],
    ...over,
  });
}

const upload = (hub: HubServer, key: string, snap = snapshot(), extra: Record<string, unknown> = {}) =>
  req(hub, "POST", "/api/debug-snapshots", { key, body: JSON.stringify({ uri: snap.uri, title: snap.title, kind: snap.target.kind, snapshot: snap, markdown: "client markdown sk-live-abcdefghijklmnopqrstuvwxyz", ...extra }) });

describe("Hub chat debug snapshots", () => {
  test("POST stores a re-redacted snapshot and returns share links; GET negotiates HTML / Markdown / JSON", async () => {
    const hub = makeHub();
    const key = await createUser(hub, "dev@example.com");
    expect((await req(hub, "POST", "/api/debug-snapshots", { body: "{}" })).status).toBe(401);

    const res = await upload(hub, key);
    expect(res.status).toBe(201);
    const created = (await res.json()) as { token: string; url: string; mdUrl: string; jsonUrl: string; expiresAt: string };
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(created.url).toBe(`https://hub.test/d/${created.token}`);
    expect(created.mdUrl).toBe(`${created.url}.md`);
    expect(created.jsonUrl).toBe(`${created.url}.json`);
    const ttl = Date.parse(created.expiresAt) - Date.now();
    expect(ttl).toBeGreaterThan(6.9 * 24 * 3600_000);
    expect(ttl).toBeLessThanOrEqual(7 * 24 * 3600_000);

    // Markdown: by suffix and by Accept. Rendered by the Hub from the redacted snapshot, not the uploaded text.
    for (const [path, headers] of [[`/d/${created.token}.md`, {}], [`/d/${created.token}`, { accept: "text/markdown" }], [`/d/${created.token}`, { accept: "text/plain" }]] as const) {
      const md = await req(hub, "GET", path, { headers });
      expect(md.status).toBe(200);
      expect(md.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      const text = await md.text();
      expect(text).toContain("# Helm chat debug: Checkout");
      expect(text).toContain(`\`${URI}\``);
      expect(text).not.toContain("sk-live-abcdefghij");
      expect(text).not.toContain("client markdown");
    }

    // JSON.
    for (const [path, headers] of [[`/d/${created.token}.json`, {}], [`/d/${created.token}`, { accept: "application/json" }]] as const) {
      const json = await req(hub, "GET", path, { headers });
      expect(json.headers.get("content-type")).toBe("application/json; charset=utf-8");
      const body = (await json.json()) as { uri: string; snapshot: ChatDebugSnapshot };
      expect(body.uri).toBe(URI);
      expect(ChatDebugSnapshotSchema.parse(body.snapshot).messages[0]?.content).not.toContain("sk-live-abcdefghij");
    }

    // HTML viewer: readable script-free conversation, strictly escaped and locked down.
    for (const headers of [{}, { accept: "text/html,application/xhtml+xml,*/*;q=0.8" }, { accept: "*/*" }] as Record<string, string>[]) {
      const page = await req(hub, "GET", `/d/${created.token}`, { headers });
      expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(page.headers.get("cache-control")).toBe("no-store");
      expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(page.headers.get("content-security-policy")).not.toContain("script-src");
      const html = await page.text();
      expect(html).toContain(`href="${created.mdUrl}"`);
      expect(html).toContain(`href="${created.jsonUrl}"`);
      expect(html).toContain("Checkout &lt;script&gt;alert(1)&lt;/script&gt; bug");
      expect(html).not.toMatch(/<script\b/i);
      expect(html).not.toContain("<img src=x");
      expect(html).not.toMatch(/<\/pre><img/);
    }
  });

  test("rejects malformed, mismatched and oversized uploads", async () => {
    const hub = makeHub();
    const key = await createUser(hub, "dev@example.com");
    expect((await req(hub, "POST", "/api/debug-snapshots", { key, body: "not json" })).status).toBe(400);
    expect((await upload(hub, key, snapshot(), { uri: "helm://chat/thread/thr_other" })).status).toBe(400);
    expect((await upload(hub, key, snapshot(), { kind: "studio" })).status).toBe(400);
    const huge = snapshot({ messages: [{ id: "m", at: "t", authorType: "owner", authorName: "O", content: "x".repeat(CHAT_DEBUG_MAX_BYTES), toolCalls: [] }] });
    expect((await upload(hub, key, huge)).status).toBe(413);
    // Admin key has no user identity.
    expect((await upload(hub, hub.adminKey)).status).toBe(403);
  });

  test("expired snapshots disappear (pruned on read)", async () => {
    const hub = makeHub();
    const key = await createUser(hub, "dev@example.com");
    const { token } = (await (await upload(hub, key)).json()) as { token: string };
    hub.store.raw.query("UPDATE hub_debug_snapshots SET expires_at = ? WHERE token = ?").run("2000-01-01T00:00:00.000Z", token);
    const gone = await req(hub, "GET", `/d/${token}.md`);
    expect(gone.status).toBe(404);
    expect(await gone.text()).toContain("expired");
    expect((hub.store.raw.query("SELECT COUNT(*) AS n FROM hub_debug_snapshots").get() as { n: number }).n).toBe(0);
    expect((await req(hub, "GET", "/d/short")).status).toBe(404);
  });

  test("DELETE is authenticated and owner-scoped", async () => {
    const hub = makeHub();
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");
    const { token } = (await (await upload(hub, alice)).json()) as { token: string };
    expect((await req(hub, "DELETE", `/api/debug-snapshots/${token}`)).status).toBe(401);
    expect((await req(hub, "DELETE", `/api/debug-snapshots/${token}`, { key: bob })).status).toBe(404);
    const del = await req(hub, "DELETE", `/api/debug-snapshots/${token}`, { key: alice });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ deleted: true });
    expect((await req(hub, "GET", `/d/${token}`)).status).toBe(404);
    // Admin can delete anyone's.
    const second = (await (await upload(hub, bob)).json()) as { token: string };
    expect((await req(hub, "DELETE", `/api/debug-snapshots/${second.token}`, { key: hub.adminKey })).status).toBe(200);
  });

  test("Accept negotiation prefers the highest q and defaults to HTML", () => {
    expect(negotiateDebugFormat(undefined)).toBe("html");
    expect(negotiateDebugFormat("*/*")).toBe("html");
    expect(negotiateDebugFormat("text/markdown, text/html;q=0.5")).toBe("md");
    expect(negotiateDebugFormat("application/json")).toBe("json");
    expect(negotiateDebugFormat("text/html, application/json")).toBe("html");
    expect(negotiateDebugFormat("application/json;q=0.2, text/plain;q=0.9")).toBe("md");
  });

  test("renders ordered conversation, folded steps, named attachments, UI fallbacks, no raw XML, and escapes HTML in every field", async () => {
    const hub = makeHub();
    const key = await createUser(hub, "sec@example.com");
    const XSS = `<script>alert("xss")</script><img src=x onerror=alert(1)><svg/onload=alert(2)>`;
    const uiId = "ui_01J00000000000000000000077";
    const citationsJson = JSON.stringify([{ text: `Quoted ${XSS}`, author: `Auth ${XSS}`, comment: `Note ${XSS}` }]);
    const ownerContent = [
      `[Browser Tab #7 (${XSS}): Page ${XSS} — https://example.test/page]`,
      "",
      `Check [safe link](https://example.test/ok) and [evil](javascript:alert(1)) and ${XSS}`,
      "",
      `<helm_citations>\n${citationsJson}\n</helm_citations>`,
      "",
      `<helm_point_context>\nPointed at: App ${XSS}\nURL: javascript:alert(9)\nDetail ${XSS}\n</helm_point_context>`,
    ].join("\n");
    const part1 = "First part before tools.";
    const part2 = "Second part after UI.";
    const evilSnap = snapshot({
      title: `Title ${XSS}`,
      helm: { version: `1.0 ${XSS}`, podId: "pod_1", podName: `Pod ${XSS}`, platform: `mac ${XSS}` },
      model: { roleName: `Role ${XSS}`, provider: `prov ${XSS}`, model: `mod ${XSS}`, harness: `har ${XSS}` },
      runs: [
        { id: "run_1", status: "completed", podId: "pod_1", podName: `Pod ${XSS}`, summary: `Sum ${XSS}`, error: `Err ${XSS}` },
      ],
      secretRequests: [{ id: "sr_1", status: "pending", title: `Sec ${XSS}` }],
      uis: [
        {
          id: uiId,
          toolCallId: "tc_ui",
          title: `Revenue ${XSS}`,
          fallback: `| Metric | Value |\n|---|---|\n| Q1 | **$10k** ${XSS} [bad](javascript:alert(3)) |`,
          kind: "html",
        },
      ],
      messages: [
        {
          id: "m_owner",
          at: "2026-12-12T09:58:00.000Z",
          authorType: "owner",
          authorName: `Owner ${XSS}`,
          podName: `Pod ${XSS}`,
          content: ownerContent,
          attachments: [{ id: "att_1", kind: "file", name: `report-${XSS}.pdf`, mimeType: `application/pdf ${XSS}`, sizeBytes: 2048 }],
          toolCalls: [],
        },
        {
          id: "m_agent",
          at: "2026-12-12T09:59:00.000Z",
          authorType: "agent",
          authorName: `Helm ${XSS}`,
          content: `${part1}${part2}`,
          order: [{ text: part1.length }, { tool: "tc_1" }, { tool: "tc_2" }, { tool: "tc_ui" }, { text: part2.length }],
          attachments: [],
          toolCalls: [
            { id: "tc_1", tool: "read_file", status: "succeeded", input: { path: `src/${XSS}.ts` }, output: `out ${XSS}`, durationMs: 42 },
            { id: "tc_2", tool: "read_file", status: "succeeded", input: { path: `src/${XSS}.ts` }, output: `out ${XSS}`, durationMs: 38 },
            { id: "tc_ui", tool: "helm_show", status: "succeeded", output: `shown as ${uiId}` },
          ],
          error: `MsgErr ${XSS}`,
        },
      ],
      logs: [{ ts: "2026-12-12T09:59:01.000Z", level: "warn", area: "app", msg: `Log ${XSS}`, data: { evil: XSS } }],
      notes: [`Note ${XSS}`],
    });

    const created = (await (await upload(hub, key, evilSnap)).json()) as { token: string };
    const page = await req(hub, "GET", `/d/${created.token}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).not.toContain("script-src");
    const html = await page.text();

    // 1. Zero scripts or executable XSS vectors in ANY real HTML tag in the document!
    const tags = html.match(/<[^>]+>/g) ?? [];
    expect(tags.length).toBeGreaterThan(10);
    for (const tag of tags) {
      expect(tag).not.toMatch(/^<\s*\/?\s*(script|img|svg|iframe|object|embed|form)\b/i);
      expect(tag).not.toMatch(/\son[a-z]+\s*=/i);
      expect(tag).not.toMatch(/(?:href|src)\s*=\s*["']?\s*(?:javascript|data|vbscript):/i);
    }

    // 2. No raw <helm_...> XML on screen!
    expect(html).not.toContain("<helm_point_context>");
    expect(html).not.toContain("&lt;helm_point_context&gt;");
    expect(html).not.toContain("<helm_citations>");
    expect(html).not.toContain("&lt;helm_citations&gt;");
    expect(html).toContain("class=\"cite-card\"");
    expect(html).toContain("class=\"ctx-card\"");

    // 3. Interleaved order preserved: First part -> folded steps (×2) -> UI fallback card -> Second part!
    const idxFirst = html.indexOf("First part before tools.");
    const idxSteps = html.indexOf("<details class=\"steps");
    const idxUi = html.indexOf("class=\"ui-card\"");
    const idxSecond = html.indexOf("Second part after UI.");
    expect(idxFirst).toBeGreaterThan(0);
    expect(idxSteps).toBeGreaterThan(idxFirst);
    expect(idxUi).toBeGreaterThan(idxSteps);
    expect(idxSecond).toBeGreaterThan(idxUi);

    // 4. Folded steps collapse identical repeats (×2), attachment is named, safe link works, UI shows fallback!
    expect(html).toContain("×2");
    expect(html).toContain("2 steps");
    expect(html).toContain("report-&lt;script&gt;");
    expect(html).toContain("2 KB");
    expect(html).toContain('href="https://example.test/ok"');
    expect(html).toContain("<strong>$10k</strong>");
    expect(html).toContain("Revenue &lt;script&gt;");
  });

  test("renderSafeMarkdown stays linear and stack-safe on 200 KB nasty Markdown and deep blockquotes", () => {
    const cases = [
      "> ".repeat(5_000) + "deeply quoted",
      `${"[".repeat(100_000)}a]b](https://example.test)`,
      `${"[".repeat(50_000)}](${"a".repeat(50_000)} )`,
      " *a*b".repeat(40_000),
      `# ${"# ".repeat(80_000)}`,
      `${"| --- ".repeat(30_000)}| nope`,
    ];
    for (const md of cases) {
      const t0 = performance.now();
      const out = renderSafeMarkdown(md);
      const elapsed = performance.now() - t0;
      expect(out.length).toBeGreaterThan(0);
      expect(elapsed, `len=${md.length} took ${elapsed.toFixed(1)}ms`).toBeLessThan(1_500);
    }
  });
});
