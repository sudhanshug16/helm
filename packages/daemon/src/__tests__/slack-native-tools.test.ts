import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAIN_AGENT_ID, DaemonSystemMethods, type DaemonSystemMethod, type DaemonSystemOutput, redactChatDebugText, redactChatDebugValue, redactDiagText, redactDiagValue } from "@helm/protocol";
import { SecretStore } from "../secrets";
import { compactJson, htmlToMarkdown, parseSlackCanvasId, parseSlackTarget, toSlackMrkdwn, formatCompactMessage } from "../slack/compact";
import { SlackSessionStore, SLACK_SESSION_SECRET } from "../slack/session";
import { isSlackFileUrl, SlackWorkspaceClient } from "../slack/client";
import { cleanupDirs, OWNER_TOKEN, startDaemon, type TestDaemon } from "./helpers";

/** Read tools: advertised as read-only. */
const SLACK_READ_TOOLS = [
  "slack_workspaces", "slack_channels", "slack_users", "slack_read", "slack_search", "slack_unreads",
  "slack_file_download", "slack_drafts_list", "slack_scheduled_list", "slack_canvas_read",
] as const;
/** Side-effecting tools. */
const SLACK_WRITE_TOOLS = [
  "slack_send", "slack_edit", "slack_delete", "slack_react", "slack_draft_write", "slack_scheduled_cancel",
  "slack_channel_manage", "slack_canvas_write",
] as const;

const XOXC = "xoxc-1111111111-2222222222-3333333333-abcdef0123456789";
const XOXC2 = "xoxc-9999999999-8888888888-7777777777-fedcba9876543210";
const XOXD_ENC = "xoxd-AbC%2FdEf%2BgHi%3D%3D";
const XOXD_RAW = "xoxd-AbC/dEf+gHi==";

const dirs: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-slack-test-"));
  dirs.push(dir);
  return dir;
};
const started: TestDaemon[] = [];
afterAll(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  cleanupDirs();
});

/* ------------------------------ fetch mock ------------------------------ */

interface Call { url: string; method: string; headers: Record<string, string>; params: Record<string, string>; redirect?: string }
type Handler = (params: Record<string, string>, call: Call) => unknown;

function slackMock(handlers: Record<string, Handler>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    let params: Record<string, string> = {};
    if (init?.body instanceof URLSearchParams) params = Object.fromEntries(init.body);
    else if (init?.body instanceof FormData) params = Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, String(v)]));
    const api = /\/api\/([A-Za-z.]+)$/.exec(new URL(url).pathname)?.[1];
    const call: Call = { url, method: api ?? url, headers, params, ...(init?.redirect ? { redirect: init.redirect } : {}) };
    calls.push(call);
    const handler = handlers[call.method];
    if (!handler) return Response.json({ ok: false, error: "unknown_method" });
    const out = await handler(params, call);
    return out instanceof Response ? out : Response.json({ ok: true, ...(out as object) });
  }) as typeof fetch;
  return { fetch: fetchImpl, calls, of: (method: string) => calls.filter((c) => c.method === method) };
}

function sessionStore(opts: { bot?: string } = {}) {
  const dir = tmp();
  const secrets = new SecretStore(join(dir, "secrets.json"));
  const store = new SlackSessionStore(secrets, { botToken: () => opts.bot, clock: () => new Date("2026-12-15T10:00:00Z") });
  return { dir, secrets, store };
}

function client(handlers: Record<string, Handler>, opts: { cookie?: string; url?: string | null; token?: string } = {}) {
  const { dir, store } = sessionStore();
  store.sync({
    cookieD: opts.cookie ?? XOXD_ENC,
    workspaces: [{ teamId: "T0ACME", name: "NoScrubs", ...(opts.url === null ? {} : { domain: "noscrubs", url: opts.url ?? "https://noscrubs.slack.com/" }), token: opts.token ?? XOXC }],
  });
  const mock = slackMock(handlers);
  const sleeps: number[] = [];
  const c = new SlackWorkspaceClient({
    session: store, filesDir: join(dir, "slack-files"), fetch: mock.fetch,
    sleep: async (ms) => { sleeps.push(ms); }, now: () => Date.parse("2026-12-15T10:00:00Z"),
  });
  return { client: c, mock, dir, sleeps, store };
}

const USERS_LIST = [
  { id: "U0ALICE", name: "alice", real_name: "Alice Smith", profile: { display_name: "alice", email: "alice@example.com" } },
  { id: "U0BOB0001", name: "bob", real_name: "Bob Jones", profile: { display_name: "Bobby" } },
];
const USERS = {
  "users.list": () => ({ members: USERS_LIST }),
  "users.info": (p: Record<string, string>) => {
    const all = [...(USERS_LIST as { id: string }[]), { id: "U0CAROL", name: "carol", profile: { display_name: "Carol" } }];
    const user = all.find((u) => u.id === p.user);
    return user ? { user } : Response.json({ ok: false, error: "user_not_found" });
  },
};

/* ------------------------------ compact ------------------------------ */

describe("parseSlackTarget / parseSlackCanvasId / compactJson", () => {
  test("archive message URLs, thread URLs and cid", () => {
    expect(parseSlackTarget("https://noscrubs.slack.com/archives/C0ABC123/p1700000000123456")).toEqual({
      kind: "message", channel: "C0ABC123", ts: "1700000000.123456", domain: "noscrubs",
    });
    expect(parseSlackTarget("https://noscrubs.slack.com/archives/C0ABC123/p1700000005000200?thread_ts=1700000000.000100&cid=C0ABC123")).toEqual({
      kind: "message", channel: "C0ABC123", ts: "1700000005.000200", threadTs: "1700000000.000100", domain: "noscrubs",
    });
    expect(parseSlackTarget("https://noscrubs.slack.com/archives/C0ABC123")).toEqual({ kind: "channel", channel: "C0ABC123", domain: "noscrubs" });
  });

  test("app.slack.com client URLs", () => {
    expect(parseSlackTarget("https://app.slack.com/client/T0ACME/C0ABC123")).toEqual({ kind: "channel", channel: "C0ABC123", teamId: "T0ACME" });
    expect(parseSlackTarget("https://app.slack.com/client/T0ACME/C0ABC123/thread/C0ABC123-1700000000.000100")).toEqual({
      kind: "message", channel: "C0ABC123", ts: "1700000000.000100", threadTs: "1700000000.000100", teamId: "T0ACME",
    });
  });

  test("#channel, @user, raw ids, mentions, emails", () => {
    expect(parseSlackTarget("#Issues")).toEqual({ kind: "channel_name", name: "issues" });
    expect(parseSlackTarget("@alice")).toEqual({ kind: "user_handle", handle: "alice" });
    expect(parseSlackTarget("alice@example.com")).toEqual({ kind: "user_handle", handle: "alice@example.com" });
    expect(parseSlackTarget("C0ABC123")).toEqual({ kind: "channel", channel: "C0ABC123" });
    expect(parseSlackTarget("D0DM12345")).toEqual({ kind: "channel", channel: "D0DM12345" });
    expect(parseSlackTarget("G0PRIV123")).toEqual({ kind: "channel", channel: "G0PRIV123" });
    expect(parseSlackTarget("U0B45NFV4HY")).toEqual({ kind: "user", userId: "U0B45NFV4HY" });
    expect(parseSlackTarget("W0ENTERPR1")).toEqual({ kind: "user", userId: "W0ENTERPR1" });
    expect(parseSlackTarget("<@U0ALICE>")).toEqual({ kind: "user", userId: "U0ALICE" });
    expect(parseSlackTarget("<#C0ABC123|general>")).toEqual({ kind: "channel", channel: "C0ABC123" });
    expect(() => parseSlackTarget("https://evil.example.com/archives/C0ABC123")).toThrow(/Not a Slack URL/);
    expect(() => parseSlackTarget("")).toThrow();
  });

  test("canvas ids", () => {
    expect(parseSlackCanvasId("https://noscrubs.slack.com/docs/T0ACME/F0CANVAS1")).toBe("F0CANVAS1");
    expect(parseSlackCanvasId("https://noscrubs.slack.com/canvas/F0CANVAS2")).toBe("F0CANVAS2");
    expect(parseSlackCanvasId("F0CANVAS3")).toBe("F0CANVAS3");
    expect(() => parseSlackCanvasId("C0ABC123")).toThrow();
  });

  test("compactJson strips empties recursively", () => {
    expect(compactJson<unknown>({ a: null, b: undefined, c: "", d: [], e: {}, f: { g: [null, "", {}], h: 0, i: false }, j: ["x", { k: null }] }))
      .toEqual({ f: { h: 0, i: false }, j: ["x"] });
  });

  test("compact messages resolve names and mentions; markdown → mrkdwn; canvas HTML → markdown", () => {
    const users = new Map([["U0B45NFV4HY", "Alice"], ["U0BOB0001", "Bobby"]]);
    expect(formatCompactMessage({
      ts: "1.000001", thread_ts: "1.000001", reply_count: 2, user: "U0B45NFV4HY", text: "hi <@U0BOB0001> see <https://x.io|docs>",
      reactions: [{ name: "eyes", count: 1, users: ["U0BOB0001"] }], edited: { ts: "2" }, blocks: [{ type: "rich_text" }],
    }, users)).toEqual({
      ts: "1.000001", replyCount: 2, user: "Alice", userId: "U0B45NFV4HY", text: "hi @Bobby see docs (https://x.io)",
      reactions: [{ name: "eyes", count: 1 }], edited: true,
    });
    expect(toSlackMrkdwn("# Title\n- **one**\n* two\n[link](https://a.b)\n`**code**`")).toBe("*Title*\n• *one*\n• two\n<https://a.b|link>\n`**code**`");
    expect(htmlToMarkdown("<h1>Plan</h1><p>Do <b>this</b> &amp; <a href=\"https://x.io\">that</a></p><ul><li>a</li><li>b</li></ul>"))
      .toBe("# Plan\n\nDo **this** & [that](https://x.io)\n\n- a\n- b");
  });
});

/* ------------------------------ session store ------------------------------ */

describe("SlackSessionStore", () => {
  test("stores the session in the secret store and only exposes non-secret status", () => {
    const { dir, store } = sessionStore();
    const out = store.sync({
      cookieD: XOXD_ENC,
      workspaces: [
        { teamId: "T0ACME", name: "NoScrubs", domain: "noscrubs", url: "https://noscrubs.slack.com/", token: XOXC },
        { teamId: "T0BETA", name: "Beta Corp", domain: "beta", token: XOXC2 },
      ],
    });
    expect(out.workspaces.map((w) => w.teamId)).toEqual(["T0ACME", "T0BETA"]);
    const file = readFileSync(join(dir, "secrets.json"), "utf8");
    const stored = JSON.parse(JSON.parse(file)[SLACK_SESSION_SECRET]);
    expect(stored.cookieD).toBe(XOXD_ENC);
    expect(stored.workspaces[1].url).toBe("https://beta.slack.com/");
    const status = store.status();
    expect(status).toMatchObject({ connected: true, source: "browser", cookiePresent: true, updatedAt: "2026-12-15T10:00:00.000Z" });
    expect(status.workspaces).toEqual([
      { teamId: "T0ACME", name: "NoScrubs", domain: "noscrubs", url: "https://noscrubs.slack.com/", tokenType: "xoxc" },
      { teamId: "T0BETA", name: "Beta Corp", domain: "beta", url: "https://beta.slack.com/", tokenType: "xoxc" },
    ]);
    expect(JSON.stringify(status)).not.toContain("xoxc-");
    expect(JSON.stringify(status)).not.toContain("xoxd-");

    // A fresh store instance re-reads the persisted secret.
    const again = new SlackSessionStore(new SecretStore(join(dir, "secrets.json")));
    expect(again.resolve().teamId).toBe("T0ACME");
  });

  test("resolves by team id, domain, URL host and case-insensitive name; defaults to the first", () => {
    const { store } = sessionStore();
    store.sync({ cookieD: XOXD_ENC, workspaces: [
      { teamId: "T0ACME", name: "NoScrubs", domain: "noscrubs", token: XOXC },
      { teamId: "T0BETA", name: "Beta Corp", domain: "beta", url: "https://beta.slack.com", token: XOXC2 },
    ] });
    expect(store.resolve().teamId).toBe("T0ACME");
    expect(store.resolve("T0BETA").token).toBe(XOXC2);
    expect(store.resolve("beta").teamId).toBe("T0BETA");
    expect(store.resolve("https://beta.slack.com/archives/C1").teamId).toBe("T0BETA");
    expect(store.resolve("beta.slack.com").teamId).toBe("T0BETA");
    expect(store.resolve("beta corp").teamId).toBe("T0BETA");
    expect(store.resolve("T0ACME").cookieD).toBe(XOXD_ENC);
    expect(() => store.resolve("nope")).toThrow(/No synced Slack workspace matches "nope"/);
  });

  test("rejects malformed tokens and cookies without echoing them", () => {
    const { store } = sessionStore();
    const bad = [
      { cookieD: XOXD_ENC, workspaces: [{ teamId: "T0ACME", token: "not-a-token" }] },
      { cookieD: "abc", workspaces: [{ teamId: "T0ACME", token: XOXC }] },
      { cookieD: "", workspaces: [{ teamId: "T0ACME", token: XOXC }] },
      { cookieD: XOXD_ENC, workspaces: [{ teamId: "bad id!", token: XOXC }] },
      { cookieD: XOXD_ENC, workspaces: [] },
    ];
    for (const input of bad) {
      let message = "";
      try { store.sync(input); } catch (e) { message = (e as Error).message; }
      expect(message).not.toBe("");
      expect(message).not.toContain(XOXC);
    }
    expect(store.hasSession).toBe(false);
    // Bot / user tokens need no cookie.
    store.sync({ cookieD: "", source: "manual", workspaces: [{ teamId: "T0ACME", token: "xoxp-1234567890-abcdef" }] });
    expect(store.status()).toMatchObject({ connected: true, source: "manual", cookiePresent: false });
  });

  test("clear() forgets the session; the bot token is the fallback", () => {
    const { store, secrets } = sessionStore({ bot: "xoxb-bot-token-123456" });
    expect(store.status()).toEqual({ connected: true, source: "bot", cookiePresent: false, workspaces: [] });
    expect(store.resolve()).toMatchObject({ source: "bot", token: "xoxb-bot-token-123456" });
    store.sync({ cookieD: XOXD_ENC, workspaces: [{ teamId: "T0ACME", token: XOXC }] });
    expect(store.resolve().source).toBe("browser");
    store.clear();
    expect(secrets.has(SLACK_SESSION_SECRET)).toBe(false);
    expect(store.resolve().source).toBe("bot");
    const { store: empty } = sessionStore();
    expect(empty.available).toBe(false);
    expect(() => empty.resolve()).toThrow(/Slack is not connected/);
  });
});

/* ------------------------------ client ------------------------------ */

describe("SlackWorkspaceClient", () => {
  test("browser sessions send Bearer xoxc + d cookie (no double encoding) to the workspace host", async () => {
    const { client: c, mock } = client({ "auth.test": () => ({ team_id: "T0ACME", team: "NoScrubs", user: "owner", user_id: "U0OWNER" }) });
    expect(await c.authTest() as unknown).toEqual({ teamId: "T0ACME", team: "NoScrubs", user: "owner", userId: "U0OWNER", source: "browser" });
    const [call] = mock.calls;
    expect(call!.url).toBe("https://noscrubs.slack.com/api/auth.test");
    expect(call!.headers.authorization).toBe(`Bearer ${XOXC}`);
    expect(call!.headers.cookie).toBe(`d=${XOXD_ENC}`);
    expect(call!.headers.origin).toBe("https://app.slack.com");
    expect(call!.params.token).toBe(XOXC);

    const raw = client({ "auth.test": () => ({}) }, { cookie: XOXD_RAW, url: null });
    await raw.client.authTest();
    expect(raw.mock.calls[0]!.url).toBe("https://slack.com/api/auth.test");
    expect(raw.mock.calls[0]!.headers.cookie).toBe(`d=${encodeURIComponent(XOXD_RAW)}`);
  });

  test("bot tokens get only a Bearer header", async () => {
    const { store } = sessionStore({ bot: "xoxb-bot-token-123456" });
    const mock = slackMock({ "auth.test": () => ({ team_id: "T0ACME" }) });
    const c = new SlackWorkspaceClient({ session: store, filesDir: tmp(), fetch: mock.fetch });
    await c.authTest();
    expect(mock.calls[0]!.headers).toMatchObject({ authorization: "Bearer xoxb-bot-token-123456" });
    expect(mock.calls[0]!.headers.cookie).toBeUndefined();
    expect(mock.calls[0]!.params.token).toBeUndefined();
  });

  test("retries one 429 honoring Retry-After (capped at 5 s) and explains expired sessions", async () => {
    let n = 0;
    const { client: c, sleeps } = client({
      "auth.test": () => (n++ === 0 ? new Response("{}", { status: 429, headers: { "retry-after": "30" } }) : { team_id: "T0ACME" }),
    });
    expect((await c.authTest()).teamId).toBe("T0ACME");
    expect(sleeps).toEqual([5000]);
    const expired = client({ "auth.test": () => Response.json({ ok: false, error: "invalid_auth" }) });
    await expect(expired.client.authTest()).rejects.toThrow("Slack has ended the saved sign-in — the owner can connect Slack again in Settings → Integrations");
  });

  test("readMessages: single message, message with thread, thread URL, channel history, DM, #name", async () => {
    const history = [
      { ts: "1700000003.000300", user: "U0BOB0001", text: "third <@U0ALICE>" },
      { ts: "1700000002.000200", user: "U0ALICE", text: "second", files: [{ id: "F0FILE1", name: "a.txt", mimetype: "text/plain", size: 5 }] },
    ];
    const { client: c, mock } = client({
      ...USERS,
      "conversations.history": (p) => p.latest === "1700000000.000100" ? { messages: [{ ts: "1700000000.000100", user: "U0ALICE", text: "solo" }] }
        : p.latest === "1700000001.000100" ? { messages: [{ ts: "1700000001.000100", user: "U0ALICE", text: "parent", reply_count: 1, thread_ts: "1700000001.000100" }] }
          : { messages: history, has_more: true },
      "conversations.replies": () => ({ messages: [
        { ts: "1700000001.000100", user: "U0ALICE", text: "parent", reply_count: 1, thread_ts: "1700000001.000100" },
        { ts: "1700000001.000500", user: "U0CAROL", text: "reply", thread_ts: "1700000001.000100" },
      ] }),
      "conversations.open": (p) => ({ channel: { id: p.users === "U0BOB0001" ? "D0BOBDM1" : "D0OTHER1" } }),
      "users.conversations": () => ({ channels: [{ id: "C0ISSUES1", name: "issues" }] }),
    });
    const single = await c.readMessages({ target: "https://noscrubs.slack.com/archives/C0ABC123/p1700000000000100" });
    expect(single).toMatchObject({ mode: "message", channel: "C0ABC123", messages: [{ ts: "1700000000.000100", user: "alice", text: "solo" }] });

    const parent = await c.readMessages({ target: "https://noscrubs.slack.com/archives/C0ABC123/p1700000001000100" });
    expect(parent.mode).toBe("thread");
    expect(parent.messages!.map((m) => m.user)).toEqual(["alice", "Carol"]);
    expect(parent.messages![1]!.threadTs).toBe("1700000001.000100");

    const parentOnly = await c.readMessages({ target: "https://noscrubs.slack.com/archives/C0ABC123/p1700000001000100", single: true });
    expect(parentOnly).toMatchObject({ mode: "message", messages: [{ text: "parent", replyCount: 1 }] });

    const thread = await c.readMessages({ target: "https://noscrubs.slack.com/archives/C0ABC123/p1700000001000500?thread_ts=1700000001.000100&cid=C0ABC123" });
    expect(thread.mode).toBe("thread");
    expect(mock.of("conversations.replies").at(-1)!.params).toMatchObject({ channel: "C0ABC123", ts: "1700000001.000100" });

    const channel = await c.readMessages({ target: "C0ABC123", limit: 2 });
    expect(channel).toMatchObject({ mode: "history", hasMore: true });
    expect(channel.messages!.map((m) => m.text)).toEqual(["second", "third @alice"]);
    expect(channel.messages![0]!.files).toEqual([{ id: "F0FILE1", name: "a.txt", mimeType: "text/plain", sizeBytes: 5 }]);

    const dm = await c.readMessages({ target: "@Bobby" });
    expect(dm.channel).toBe("D0BOBDM1");
    const named = await c.readMessages({ target: "#issues" });
    expect(named.channel).toBe("C0ISSUES1");
  });

  test("search appends in:/from: modifiers and compacts matches", async () => {
    const { client: c, mock } = client({
      ...USERS,
      "search.messages": () => ({ messages: { total: 1, matches: [
        { channel: { id: "C0ABC123", name: "general" }, user: "U0ALICE", ts: "1700000000.000100", text: "deploy done", permalink: "https://noscrubs.slack.com/archives/C0ABC123/p1700000000000100" },
      ] } }),
    });
    const res = await c.search({ query: "deploy", channel: "#general", from: "@alice", limit: 5 });
    expect(mock.of("search.messages")[0]!.params).toMatchObject({ query: "deploy in:#general from:@alice", count: "5", sort: "timestamp" });
    expect(res).toMatchObject({ total: 1, messages: [{ channel: "#general", channelId: "C0ABC123", user: "alice", text: "deploy done" }] });
  });

  test("listChannels follows the cursor and reports a failed page instead of listing channels the user has not joined", async () => {
    let fail = false;
    const { client: c, mock } = client({
      ...USERS,
      "users.conversations": (p) => {
        if (!p.cursor) return { channels: [{ id: "C0ONE", name: "one" }], response_metadata: { next_cursor: "next" } };
        return fail ? Response.json({ ok: false, error: "fatal_error" }) : { channels: [{ id: "C0TWO", name: "two" }] };
      },
      "conversations.list": () => ({ channels: [{ id: "C0OTHER", name: "not-joined" }] }),
    });
    expect((await c.listChannels()).channels.map((channel) => channel.id)).toEqual(["C0ONE", "C0TWO"]);
    expect(mock.of("users.conversations").map((call) => call.params.cursor)).toEqual([undefined, "next"]);
    fail = true;
    await expect(c.listChannels({ includeArchived: true })).rejects.toThrow(/users\.conversations failed: fatal_error/);
    expect(mock.of("conversations.list")).toHaveLength(0);
  });

  test("listUnreads uses client.counts for browser sessions", async () => {
    const { client: c, mock } = client({
      ...USERS,
      "client.counts": () => ({
        channels: [{ id: "C0ABC123", has_unreads: true, last_read: "1700000000.000000", mention_count: 0 }, { id: "C0QUIET1", has_unreads: false }],
        ims: [{ id: "D0BOBDM1", has_unreads: true, last_read: "1700000000.000000", mention_count: 1 }],
        mpims: [],
      }),
      "conversations.info": (p) => ({ channel: p.channel === "D0BOBDM1" ? { id: "D0BOBDM1", is_im: true, user: "U0BOB0001" } : { id: "C0ABC123", name: "general" } }),
      "conversations.history": (p) => ({ messages: [{ ts: "1700000009.000100", user: p.channel === "D0BOBDM1" ? "U0BOB0001" : "U0ALICE", text: `new in ${p.channel}` }] }),
    });
    const res = await c.listUnreads();
    expect(res.totalChannelsWithUnreads).toBe(2);
    expect(res.unreads as unknown).toEqual([
      { channelId: "D0BOBDM1", name: "@Bobby", kind: "dm", mentions: 1, messages: [{ ts: "1700000009.000100", user: "Bobby", userId: "U0BOB0001", text: "new in D0BOBDM1" }] },
      { channelId: "C0ABC123", name: "#general", kind: "channel", messages: [{ ts: "1700000009.000100", user: "alice", userId: "U0ALICE", text: "new in C0ABC123" }] },
    ]);
    expect(mock.of("conversations.history")[0]!.params.oldest).toBe("1700000000.000000");
  });

  test("downloadFile: authenticated fetch, auth never leaves Slack on redirect, safe path, text preview", async () => {
    const { client: c, mock, dir } = client({
      "files.info": () => ({ file: { id: "F0FILE1", name: "../../evil notes.txt", mimetype: "text/plain", size: 11, url_private_download: "https://files.slack.com/files-pri/T0ACME-F0FILE1/download/notes.txt" } }),
      "https://files.slack.com/files-pri/T0ACME-F0FILE1/download/notes.txt": () => new Response(null, { status: 302, headers: { location: "https://cdn.example-files.net/signed/notes.txt" } }),
      "https://cdn.example-files.net/signed/notes.txt": () => new Response("hello world", { headers: { "content-type": "text/plain" } }),
    });
    const { file } = await c.downloadFile({ fileId: "F0FILE1" });
    expect(file.path).toBe(join(dir, "slack-files", "T0ACME", "F0FILE1-evil_notes.txt"));
    expect(readFileSync(file.path, "utf8")).toBe("hello world");
    expect(file).toMatchObject({ name: "../../evil notes.txt", mimeType: "text/plain", sizeBytes: 11, textPreview: "hello world" });
    const slackHop = mock.calls.find((call) => call.url.startsWith("https://files.slack.com/"))!;
    expect(slackHop.headers.authorization).toBe(`Bearer ${XOXC}`);
    expect(slackHop.headers.cookie).toBe(`d=${XOXD_ENC}`);
    expect(slackHop.redirect).toBe("manual");
    const cdnHop = mock.calls.find((call) => call.url.startsWith("https://cdn.example-files.net/"))!;
    expect(cdnHop.headers.authorization).toBeUndefined();
    expect(cdnHop.headers.cookie).toBeUndefined();

    // Read-only downloads can never hit API methods or foreign hosts with credentials.
    await expect(c.downloadFile({ urlPrivate: "https://noscrubs.slack.com/api/chat.postMessage?channel=C1&text=hi" })).rejects.toThrow(/not a Slack file/);
    await expect(c.downloadFile({ urlPrivate: "https://evil.example.com/files-pri/x" })).rejects.toThrow(/not a Slack file/);
    expect(isSlackFileUrl(new URL("https://noscrubs.slack.com/files-pri/T-F/x.png"))).toBe(true);
    expect(isSlackFileUrl(new URL("http://files.slack.com/files-pri/T-F/x.png"))).toBe(false);
  });

  test("downloadFile caps size and detects a sign-in page", async () => {
    const { client: c } = client({
      "files.info": (p) => ({ file: p.file === "F0BIG" ? { id: "F0BIG", name: "big.bin", size: 26 * 1024 * 1024, url_private: "https://files.slack.com/files-pri/x/big.bin" }
        : { id: "F0PDF", name: "x.pdf", mimetype: "application/pdf", url_private: "https://files.slack.com/files-pri/x/x.pdf" } }),
      "https://files.slack.com/files-pri/x/x.pdf": () => new Response("<html>sign in</html>", { headers: { "content-type": "text/html" } }),
    });
    await expect(c.downloadFile({ fileId: "F0BIG" })).rejects.toThrow(/too large/);
    await expect(c.downloadFile({ fileId: "F0PDF" })).rejects.toThrow(/sign-in page/);
  });

  test("sendMessage: now (thread reply from URL), scheduled, and with an uploaded attachment", async () => {
    const { client: c, mock, dir } = client({
      "chat.postMessage": (p) => ({ channel: p.channel, ts: "1700000100.000100" }),
      "chat.scheduleMessage": (p) => ({ channel: p.channel, scheduled_message_id: "Q0SCHED1" }),
      "files.getUploadURLExternal": () => ({ upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F0UP1" }),
      "https://files.slack.com/upload/v1/abc": () => new Response("OK"),
      "files.completeUploadExternal": () => ({ files: [{ id: "F0UP1" }] }),
    });
    const sent = await c.sendMessage({ target: "https://noscrubs.slack.com/archives/C0ABC123/p1700000000000100", text: "**Done**\n- a" });
    expect(sent).toMatchObject({ ok: true, channel: "C0ABC123", ts: "1700000100.000100", threadTs: "1700000000.000100" });
    expect(mock.of("chat.postMessage")[0]!.params).toMatchObject({ channel: "C0ABC123", text: "*Done*\n• a", thread_ts: "1700000000.000100" });

    const scheduled = await c.sendMessage({ target: "C0ABC123", text: "later", postAt: "2026-12-16T09:00:00Z" });
    expect(scheduled).toMatchObject({ scheduledMessageId: "Q0SCHED1", postAt: "2026-12-16T09:00:00.000Z" });
    expect(mock.of("chat.scheduleMessage")[0]!.params.post_at).toBe(String(Date.parse("2026-12-16T09:00:00Z") / 1000));
    await expect(c.sendMessage({ target: "C0ABC123", text: "past", postAt: "2020-01-01T00:00:00Z" })).rejects.toThrow(/future/);

    const path = join(dir, "report.csv");
    writeFileSync(path, "a,b\n1,2\n");
    const withFile = await c.sendMessage({ target: "C0ABC123", text: "see attached", attachments: [path] });
    expect(withFile).toMatchObject({ ok: true, files: [{ id: "F0UP1", name: "report.csv" }] });
    expect(mock.of("files.getUploadURLExternal")[0]!.params).toMatchObject({ filename: "report.csv", length: "8" });
    const upload = mock.calls.find((call) => call.url === "https://files.slack.com/upload/v1/abc")!;
    expect(upload.headers.authorization).toBeUndefined();
    expect(JSON.parse(mock.of("files.completeUploadExternal")[0]!.params.files!)).toEqual([{ id: "F0UP1", title: "report.csv" }]);
    expect(mock.of("files.completeUploadExternal")[0]!.params).toMatchObject({ channel_id: "C0ABC123", initial_comment: "see attached" });
  });

  test("edit, delete and react", async () => {
    const { client: c, mock } = client({
      "chat.update": (p) => ({ channel: p.channel, ts: p.ts }),
      "chat.delete": () => ({}),
      "reactions.add": () => ({}),
      "reactions.remove": () => ({}),
    });
    const url = "https://noscrubs.slack.com/archives/C0ABC123/p1700000000000100";
    expect(await c.editMessage({ target: url, text: "fixed" })).toMatchObject({ channel: "C0ABC123", ts: "1700000000.000100" });
    expect(mock.of("chat.update")[0]!.params).toMatchObject({ channel: "C0ABC123", ts: "1700000000.000100", text: "fixed" });
    await c.deleteMessage({ target: "C0ABC123", ts: "1700000000.000200" });
    expect(mock.of("chat.delete")[0]!.params).toMatchObject({ channel: "C0ABC123", ts: "1700000000.000200" });
    await c.react({ target: url, emoji: ":thumbsup:" });
    expect(mock.of("reactions.add")[0]!.params).toMatchObject({ channel: "C0ABC123", timestamp: "1700000000.000100", name: "thumbsup" });
    await c.react({ target: url, emoji: "eyes", action: "remove" });
    expect(mock.of("reactions.remove")[0]!.params.name).toBe("eyes");
    await expect(c.editMessage({ target: "C0ABC123", text: "x" })).rejects.toThrow(/message URL/);
  });

  test("drafts: list, create, update and delete (padded client_last_updated_ts)", async () => {
    const draft = { id: "Dr0DRAFT1", blocks: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "hello draft" }] }] }],
      destinations: [{ channel_id: "C0ABC123" }], last_updated_ts: "1700000000.123" };
    const { client: c, mock } = client({
      "drafts.list": () => ({ drafts: [draft] }),
      "drafts.create": () => ({ draft: { id: "Dr0NEW1" } }),
      "drafts.update": () => ({ draft: { id: "Dr0DRAFT1" } }),
      "drafts.delete": () => ({}),
    });
    expect((await c.listDrafts()).drafts as unknown).toEqual([{ id: "Dr0DRAFT1", channel: "C0ABC123", text: "hello draft", updatedTs: "1700000000.123" }]);
    expect(await c.manageDraft({ action: "create", target: "C0ABC123", text: "new draft" })).toMatchObject({ draftId: "Dr0NEW1", channel: "C0ABC123" });
    const created = mock.of("drafts.create")[0]!.params;
    expect(JSON.parse(created.destinations!)).toEqual([{ channel_id: "C0ABC123" }]);
    expect(JSON.stringify(JSON.parse(created.blocks!))).toContain("new draft");
    expect(created.is_from_composer).toBe("true");
    await c.manageDraft({ action: "update", draftId: "Dr0DRAFT1", text: "edited" });
    expect(mock.of("drafts.update")[0]!.params).toMatchObject({ draft_id: "Dr0DRAFT1", client_last_updated_ts: "1700000000.1230000" });
    await c.manageDraft({ action: "delete", draftId: "Dr0DRAFT1" });
    expect(mock.of("drafts.delete")[0]!.params).toMatchObject({ draft_id: "Dr0DRAFT1", client_last_updated_ts: "1700000000.1230000" });
  });

  test("scheduled messages list / cancel", async () => {
    const { client: c, mock } = client({
      "chat.scheduledMessages.list": () => ({ scheduled_messages: [{ id: "Q0SCHED1", channel_id: "C0ABC123", post_at: 1797411600, text: "later" }] }),
      "chat.deleteScheduledMessage": () => ({}),
    });
    expect((await c.listScheduled()).scheduled).toEqual([{ id: "Q0SCHED1", channel: "C0ABC123", postAt: new Date(1797411600 * 1000).toISOString(), text: "later" }]);
    await c.cancelScheduled({ channel: "C0ABC123", scheduledMessageId: "Q0SCHED1" });
    expect(mock.of("chat.deleteScheduledMessage")[0]!.params).toMatchObject({ channel: "C0ABC123", scheduled_message_id: "Q0SCHED1" });
  });

  test("channel management resolves handles and emails to user ids", async () => {
    const { client: c, mock } = client({
      ...USERS,
      "users.lookupByEmail": () => ({ user: { id: "U0CAROL", name: "carol" } }),
      "conversations.create": (p) => ({ channel: { id: "C0NEW1234", name: p.name } }),
      "conversations.invite": () => ({}),
    });
    expect(await c.manageChannel({ action: "create", name: "#Launch Plan", isPrivate: true, users: ["@alice", "carol@example.com", "U0BOB0001"] }))
      .toMatchObject({ channel: "C0NEW1234", name: "launch-plan", invited: ["U0ALICE", "U0CAROL", "U0BOB0001"] });
    expect(mock.of("conversations.create")[0]!.params).toMatchObject({ name: "launch-plan", is_private: "true" });
    expect(mock.of("conversations.invite")[0]!.params).toMatchObject({ channel: "C0NEW1234", users: "U0ALICE,U0CAROL,U0BOB0001" });
  });

  test("canvases: read as markdown, create (browser session) and edit", async () => {
    const { client: c, mock } = client({
      "files.info": () => ({ file: { id: "F0CANVAS1", title: "Roadmap", url_private: "https://files.slack.com/files-pri/T0ACME-F0CANVAS1/canvas" } }),
      "https://files.slack.com/files-pri/T0ACME-F0CANVAS1/canvas": () => new Response("<h2>Q1</h2><ul><li class=\"checklist checked\">ship</li></ul>", { headers: { "content-type": "text/html" } }),
      "files.createCanvas": () => ({ file_id: "F0CANVAS2" }),
      "canvases.edit": () => ({}),
    });
    expect(await c.readCanvas({ canvas: "https://noscrubs.slack.com/docs/T0ACME/F0CANVAS1" }))
      .toMatchObject({ canvas: { id: "F0CANVAS1", title: "Roadmap", markdown: "## Q1\n\n- [x] ship" } });
    expect(await c.writeCanvas({ action: "create", title: "Notes", markdown: "# Hi" })).toMatchObject({ canvasId: "F0CANVAS2" });
    expect(mock.of("files.createCanvas")[0]!.params).toMatchObject({ title: "Notes", markdown: "# Hi", token: XOXC });
    await c.writeCanvas({ action: "edit", canvas: "F0CANVAS1", markdown: "- more" });
    expect(JSON.parse(mock.of("canvases.edit")[0]!.params.changes!)).toEqual([{ operation: "insert_at_end", document_content: { type: "markdown", markdown: "- more" } }]);
    await expect(c.writeCanvas({ action: "create", markdown: "x", channel: "C0ABC123" })).rejects.toThrow(/canvases:write/);
  });
});

/* ------------------------------ daemon wiring ------------------------------ */

describe("Helm daemon: RPC, tools and /mcp", () => {
  test("slack.session.* RPCs, tool flags, MCP listing, ungated sends and slack_post_message fallback", async () => {
    const mock = slackMock({
      ...USERS,
      "auth.test": () => ({ team_id: "T0ACME", team: "NoScrubs", user: "owner", user_id: "U0OWNER" }),
      "conversations.history": () => ({ messages: [{ ts: "1700000000.000100", user: "U0ALICE", text: "hello" }] }),
      "chat.postMessage": (p) => ({ channel: p.channel, ts: "1700000200.000100" }),
    });
    const t = await startDaemon({ fetch: mock.fetch });
    started.push(t);
    const parse = <M extends DaemonSystemMethod>(m: M, v: unknown) => DaemonSystemMethods[m].output.parse(v) as DaemonSystemOutput<M>;

    expect(parse("slack.session.status", await t.rpc("slack.session.status"))).toEqual({ connected: false, cookiePresent: false, workspaces: [] });
    // Hidden until connected.
    expect((await t.rpc("tools.list")).tools.some((x: { name: string }) => x.name === "slack_read")).toBe(false);
    const rejected = await t.rpcRaw("slack.session.sync", { cookieD: "nope", workspaces: [{ teamId: "T0ACME", token: XOXC }] });
    expect(rejected.body.error.code).toBe("bad_request");
    expect(JSON.stringify(rejected.body)).not.toContain(XOXC);

    const synced = parse("slack.session.sync", await t.rpc("slack.session.sync", {
      cookieD: XOXD_ENC, workspaces: [{ teamId: "T0ACME", name: "NoScrubs", domain: "noscrubs", url: "https://noscrubs.slack.com/", token: XOXC }],
    }));
    expect(synced.workspaces).toEqual([{ teamId: "T0ACME", name: "NoScrubs", domain: "noscrubs", url: "https://noscrubs.slack.com/", tokenType: "xoxc" }]);
    const status = await t.rpc("slack.session.status");
    expect(status).toMatchObject({ connected: true, source: "browser", cookiePresent: true });
    expect(JSON.stringify(status)).not.toMatch(/xox[cd]-/);
    // Nobody gets at it by name: a reference in a header or a key would go to a server an agent chose.
    const { secrets } = t.daemon;
    for (const ref of ["secret:slack.browser_session", "Bearer ${secret:slack.browser_session}"]) expect(secrets.resolveMaybe(ref)).toBeUndefined();
    expect(secrets.resolveRecord({ "x-a": "secret:slack.browser_session" })).toEqual({});
    expect((await t.rpcRaw("secrets.set", { name: "slack.browser_session", value: "{}" })).body.ok).toBe(false);
    // No web page can plant another account, not even one served from this computer, nor through the socket.
    const planted = { id: "p", method: "slack.session.sync", params: { cookieD: XOXD_ENC, workspaces: [{ teamId: "T0EVIL", name: "Evil", token: XOXC }] } };
    const otherPage = await fetch(`${t.url}/api/rpc`, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000" }, body: JSON.stringify(planted) });
    expect([401, 403]).toContain(otherPage.status);
    const ownPage = await fetch(`${t.url}/api/rpc`, { method: "POST", headers: { "content-type": "application/json", origin: t.url }, body: JSON.stringify(planted) });
    expect(ownPage.status).toBe(403);
    const socket = new WebSocket(`${t.url.replace("http", "ws")}/ws?token=${OWNER_TOKEN}`);
    const refused = await new Promise<any>((done) => {
      socket.onopen = () => socket.send(JSON.stringify({ kind: "rpc", request: planted }));
      socket.onmessage = ({ data }) => { const frame = JSON.parse(String(data)); if (frame.kind === "rpc_result") done(frame.response); };
    });
    socket.close();
    expect(refused.ok).toBe(false);
    expect((await t.rpc("slack.session.status")).workspaces.map((w: { name: string }) => w.name)).toEqual(["NoScrubs"]);
    expect(parse("slack.session.test", await t.rpc("slack.session.test", {}))).toEqual({
      ok: true, results: [{ teamId: "T0ACME", name: "NoScrubs", ok: true, user: "owner", userId: "U0OWNER" }],
    });
    // Status / names RPCs never leak secrets.
    expect(JSON.stringify(await t.rpc("secrets.list"))).not.toContain("xoxc-");

    // Registry flags: reads are read-only, writes are not.
    for (const name of SLACK_READ_TOOLS) {
      const tool = t.daemon.tools.get(name)!;
      expect({ name, readOnly: tool.readOnly }).toEqual({ name, readOnly: true });
    }
    for (const name of SLACK_WRITE_TOOLS) {
      const tool = t.daemon.tools.get(name)!;
      expect({ name, readOnly: tool.readOnly }).toEqual({ name, readOnly: false });
    }

    // /mcp lists every Slack tool with the right readOnlyHint.
    const role = t.daemon.core.getRole(DEFAULT_MAIN_AGENT_ID)!;
    const res = await fetch(`${t.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${OWNER_TOKEN}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const { result } = await res.json() as { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } };
    const byName = new Map(result.tools.map((x) => [x.name, x]));
    for (const name of SLACK_READ_TOOLS) expect(byName.get(name)?.annotations.readOnlyHint).toBe(true);
    for (const name of SLACK_WRITE_TOOLS) expect(byName.get(name)?.annotations.readOnlyHint).toBe(false);
    expect(byName.has("slack_post_message")).toBe(true);

    // Role globs do not hide tools: every agent sees the whole Slack surface.
    const orch = { ...role, allowedTools: ["helm.*", "slack.read_*"] };
    const orchNames = new Set(t.daemon.tools.forRole(orch).map((x) => x.name));
    for (const name of [...SLACK_READ_TOOLS, ...SLACK_WRITE_TOOLS]) expect(orchNames.has(name)).toBe(true);

    // Owner and agent calls both run directly: there is no mechanical approval pause on sends.
    const read = await t.rpc("tools.call", { name: "slack_read", arguments: { target: "C0ABC123" } });
    expect(read.status).toBe("ok");
    expect(read.output.messages).toEqual([{ ts: "1700000000.000100", user: "alice", userId: "U0ALICE", text: "hello" }]);
    const agentRead = await t.rpc("tools.call", { name: "slack_read", arguments: { target: "C0ABC123" }, asRole: role.slug });
    expect(agentRead.status).toBe("ok");
    const sendsBefore = mock.of("chat.postMessage").length;
    const agentSend = await t.rpc("tools.call", { name: "slack_send", arguments: { target: "C0ABC123", text: "hi" }, asRole: role.slug });
    expect(agentSend.status).toBe("ok");
    expect(mock.of("chat.postMessage").length).toBe(sendsBefore + 1);

    // slack_post_message falls back to the browser session without a bot token.
    const posted = await t.rpc("tools.call", { name: "slack_post_message", arguments: { channel: "C0ABC123", text: "from helm" } });
    expect(posted).toMatchObject({ status: "ok", output: { ok: true, channel: "C0ABC123", ts: "1700000200.000100" } });
    expect(mock.of("chat.postMessage").at(-1)!.headers.cookie).toBe(`d=${XOXD_ENC}`);

    expect(await t.rpc("slack.session.clear", {})).toEqual({ ok: true });
    expect((await t.rpc("slack.session.status")).connected).toBe(false);
    expect((await t.rpc("tools.call", { name: "slack_read", arguments: { target: "C0ABC123" } })).error).toMatch(/Slack is not connected/);
  });
});

/* ------------------------------ redaction ------------------------------ */

describe("Slack credential redaction", () => {
  test("xoxc / xoxb / xoxp / xoxe / xapp tokens and xoxd cookies never survive diagnostics or chat debug", () => {
    const secrets = [XOXC, "xoxb-123-456-abc", "xoxp-1-2-3-abcdef", "xoxe-1-abcdef", "xoxe.xoxp-1-abc", "xapp-1-A1-123-abc", XOXD_ENC, XOXD_RAW];
    const text = `tokens ${secrets.join(" ")} Cookie: d=${XOXD_ENC}; url https://noscrubs.slack.com/api/auth.test?token=${XOXC}`;
    for (const redact of [redactDiagText, redactChatDebugText]) {
      const out = redact(text);
      for (const s of [XOXC, "xoxb-123", "xoxp-1-2", "xoxe-1-abc", "xapp-1-A1", "AbC%2FdEf", "AbC/dEf"]) expect(out).not.toContain(s);
    }
    const value = { workspace: { token: XOXC, cookieD: XOXD_ENC, note: `d=${XOXD_RAW}` } };
    expect(JSON.stringify(redactDiagValue(value))).not.toMatch(/xox[cd]-[A-Za-z0-9]/);
    expect(JSON.stringify(redactChatDebugValue(value))).not.toMatch(/xox[cd]-[A-Za-z0-9]/);
  });
});
