import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ACP_DEFAULT_ALLOWED_TOOLS, helmAgentTemplate, type AgentRoleTemplate, type Attachment, type ModelConfig } from "@helm/protocol";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CLAUDE_ATTACHMENT_NOTE } from "../acp/claude-cli";
import { newCursor, promptLines, steeringLine, type PromptCore } from "../acp/prompt";
import { formatMessageAttachments, imageDimensions, inlineAttachments, MAX_INLINE_TEXT_BYTES, MAX_PROMPT_IMAGES, promptImagePaths, readImageBase64 } from "../attachments/prompt";
import { AttachmentStore, AttachmentTooLargeError, isAttachmentId, MAX_ATTACHMENT_BYTES } from "../attachments/store";
import { AnthropicProvider } from "../llm/providers/anthropic";
import { GeminiProvider } from "../llm/providers/gemini";
import { ChatCompletionsProvider, OpenAIResponsesProvider } from "../llm/providers/openai";
import type { LlmBlock, LlmProvider } from "../llm/types";
import { cleanupDirs, MESH_TOKEN, OWNER_TOKEN, sleep, startDaemon, until, type TestDaemon } from "./helpers";

const work = mkdtempSync(join(tmpdir(), "helm-attachments-test-"));
/** A real 1×1 PNG. */
const PNG = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
const PNG_BASE64 = Buffer.from(PNG).toString("base64");
/** A PNG header claiming a size. */
const pngOf = (width: number, height: number) => {
  const bytes = PNG.slice();
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
};
const text = (value: string) => new TextEncoder().encode(value);
/** Complete log lines only: the mock may be in the middle of writing the last one. */
const lines = (path: string): any[] => (existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(0, -1).filter(Boolean).map((l) => JSON.parse(l)) : []);
const inbound = (path: string, method: string) => lines(path).filter((f) => f.dir === "in" && f.m?.method === method);

const MOCK_CODEX = join(import.meta.dir, "fixtures", "mock-codex-app-server.ts");
const MOCK_ACP = join(import.meta.dir, "fixtures", "mock-acp-agent.ts");
const BIN = join(work, "bin");
const CODEX_LOG = join(work, "codex.log");
const ACP_LOG = join(work, "acp.log");
const CLAUDE_LOG = join(work, "claude.log");
const MOCK_CLAUDE_SRC = String.raw`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.341 (Claude Code)"); process.exit(0); }
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const nextMessage = async () => { const { value, done } = await input.next(); return done ? undefined : JSON.parse(value); };
const stdin = (await nextMessage()).message.content[0].text;
appendFileSync(process.env.MOCK_CLAUDE_LOG, JSON.stringify({ args, stdin }) + "\n");
const session_id = args[args.indexOf("--session-id") + 1];
const out = (o) => console.log(JSON.stringify({ ...o, session_id }));
out({ type: "system", subtype: "init", model: "claude-sonnet-5-5" });
out({ type: "result", subtype: "success", is_error: false, result: "seen", total_cost_usd: 0 });
`;

let t: TestDaemon;
let openGate = () => {};
let gate: Promise<void> | undefined;

beforeAll(async () => {
  mkdirSync(BIN, { recursive: true });
  const claude = join(work, "mock-claude.ts");
  writeFileSync(claude, MOCK_CLAUDE_SRC);
  for (const [name, script] of [["codex", MOCK_CODEX], ["claude", claude]] as const) {
    writeFileSync(join(BIN, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(join(BIN, name), 0o755);
  }
  t = await startDaemon({
    env: { PATH: `${BIN}:${process.env.PATH ?? ""}`, HOME: work, MOCK_CODEX_LOG: CODEX_LOG, MOCK_ACP_LOG: ACP_LOG, MOCK_CLAUDE_LOG: CLAUDE_LOG },
    script: async () => {
      await gate;
      return { text: "seen" };
    },
  });
});

afterAll(async () => {
  await t.stop();
  cleanupDirs();
  rmSync(work, { recursive: true, force: true });
});

const AUTH = { authorization: `Bearer ${OWNER_TOKEN}` };

async function upload(file: Blob | undefined, name?: string, headers?: Record<string, string>, fields: Record<string, string> = {}) {
  const form = new FormData();
  if (file) form.append("file", file, name);
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const res = await fetch(`${t.url}/api/attachments/upload`, { method: "POST", body: form, headers: headers ?? AUTH });
  return { status: res.status, body: (await res.json()) as { attachment: Attachment; error?: string } };
}
const uploadPng = async (name = "shot.png") => (await upload(new Blob([PNG], { type: "image/png" }), name)).body.attachment;
const pathOf = (a: Attachment) => t.daemon.attachments.resolve(a)!.path;

describe("AttachmentStore", () => {
  const store = new AttachmentStore(join(work, "store"), 1024);

  test("saves bytes and metadata, infers type and kind, and reads them back", () => {
    const saved = store.save({ bytes: PNG, name: "shot.png" });
    expect(saved).toEqual({ id: saved.id, kind: "image", name: "shot.png", mimeType: "image/png", url: `/api/attachments/${saved.id}`, sizeBytes: PNG.length });
    expect(isAttachmentId(saved.id)).toBe(true);
    const file = store.get(saved.id)!;
    expect(file).toEqual({ path: join(store.dir, `${saved.id}.png`), name: "shot.png", mimeType: "image/png", sizeBytes: PNG.length });
    expect(new Uint8Array(readFileSync(file.path))).toEqual(PNG);
    expect(readdirSync(store.dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    expect(store.save({ bytes: text("a,b"), name: "data.csv" })).toMatchObject({ kind: "file", mimeType: "text/csv" });
    expect(store.save({ bytes: text("?"), name: "" })).toMatchObject({ kind: "file", name: "attachment.bin", mimeType: "application/octet-stream" });
  });

  test("names lose directories, control characters and leading dots", () => {
    const named = (name: string) => store.save({ bytes: text("x"), name, mimeType: "text/plain" }).name;
    expect(named("../../etc/passwd")).toBe("passwd");
    expect(named("C:\\Users\\me\\notes.txt")).toBe("notes.txt");
    expect(named("..")).toBe("attachment.txt");
    expect(named("a\nb\u202e.txt")).toBe("ab.txt");
    expect(named(`${"x".repeat(400)}.txt`)).toMatch(/^x+\.txt$/);
    expect(named("x".repeat(400)).length).toBeLessThanOrEqual(160);
  });

  test("rejects oversized and empty files and leaves nothing behind", () => {
    const before = readdirSync(store.dir).length;
    expect(() => store.save({ bytes: new Uint8Array(1025), name: "big.bin" })).toThrow(AttachmentTooLargeError);
    expect(() => new AttachmentStore(work).save({ bytes: new Uint8Array(MAX_ATTACHMENT_BYTES + 1), name: "big.bin" })).toThrow(/at most 25 MB/);
    expect(() => store.save({ bytes: new Uint8Array(), name: "empty.txt" })).toThrow(/empty/);
    expect(readdirSync(store.dir)).toHaveLength(before);
  });

  test("only well-formed ids are looked up, and metadata cannot point elsewhere", () => {
    writeFileSync(join(work, "secret.meta.json"), JSON.stringify({ file: "secret.txt" }));
    for (const id of ["../secret", "att_../../secret", "att_%2e%2e", "secret", "att_", `att_${"x".repeat(100)}`]) expect(store.get(id)).toBeUndefined();
    const id = "att_forged00";
    writeFileSync(join(work, "store", `${id}.meta.json`), JSON.stringify({ id, file: "../secret.meta.json", name: "x", mimeType: "text/plain" }));
    expect(store.get(id)).toBeUndefined();
  });

  test("resolves pod-relative, absolute and file:// URLs that exist", () => {
    const saved = store.save({ bytes: PNG, name: "shot.png" });
    const path = store.get(saved.id)!.path;
    expect(store.resolve(saved)).toEqual({ path, name: "shot.png", mimeType: "image/png", sizeBytes: PNG.length });
    expect(store.resolve({ ...saved, url: `https://pod.example:4242/api/attachments/${saved.id}?token=t` })?.path).toBe(path);
    const screenshot = join(work, "a screenshot.png");
    writeFileSync(screenshot, PNG);
    expect(store.resolve({ id: "point_1", kind: "screenshot", name: "Admin screenshot.png", url: pathToFileURL(screenshot).href }))
      .toEqual({ path: screenshot, name: "Admin screenshot.png", mimeType: "image/png", sizeBytes: PNG.length });
    for (const url of [undefined, "file:///nope/missing.png", pathToFileURL(work).href, "https://example.com/a.png", "/api/attachments/../secret", "data:text/plain,hi"]) {
      expect(store.resolve({ ...saved, url })).toBeUndefined();
    }
  });
});

describe("attachment HTTP routes", () => {
  test("upload then download round-trips, with safe headers", async () => {
    const { status, body } = await upload(new Blob([PNG], { type: "image/png" }), "shot.png");
    expect(status).toBe(201);
    expect(body.attachment).toMatchObject({ kind: "image", name: "shot.png", mimeType: "image/png", sizeBytes: PNG.length, url: `/api/attachments/${body.attachment.id}` });
    const res = await fetch(`${t.url}${body.attachment.url}`, { headers: AUTH });
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(res.headers.get("content-disposition")).toStartWith("inline;");
  });

  test("`name` and `mimeType` fields win; scriptable types download, safe ones show inline", async () => {
    const disposition = async (name: string, mimeType: string) => {
      const { attachment } = (await upload(new Blob(["x"]), "blob", undefined, { name, mimeType })).body;
      expect(attachment).toMatchObject({ name, mimeType });
      return (await fetch(`${t.url}${attachment.url}`, { headers: AUTH })).headers.get("content-disposition")!;
    };
    for (const [name, type] of [["a.html", "text/html"], ["a.svg", "image/svg+xml"], ["a.js", "application/javascript"], ["b.js", "text/javascript"], ["a.xhtml", "application/xhtml+xml"], ["a.zip", "application/zip"]] as const) {
      expect(await disposition(name, type)).toStartWith("attachment;");
    }
    for (const [name, type] of [["a.pdf", "application/pdf"], ["a.txt", "text/plain"], ["a.mp3", "audio/mpeg"], ["a.mp4", "video/mp4"]] as const) {
      expect(await disposition(name, type)).toStartWith("inline;");
    }
    expect(await disposition('naïve "q".txt', "text/plain")).toBe(`inline; filename="na_ve _q_.txt"; filename*=UTF-8''na%C3%AFve%20%22q%22.txt`);
  });

  test("needs the owner: bearer or, for downloads, `?token=`", async () => {
    const attachment = await uploadPng();
    const bad = { authorization: "Bearer wrong" };
    expect((await upload(new Blob([PNG]), "a.png", bad)).status).toBe(401);
    expect((await upload(new Blob([PNG]), "a.png", { origin: "https://evil.example" })).status).toBe(401);
    expect((await upload(new Blob([PNG]), "a.png", { authorization: `Bearer ${OWNER_TOKEN}` })).status).toBe(201);
    const get = async (query = "", headers: Record<string, string> = {}) => (await fetch(`${t.url}${attachment.url}${query}`, { headers })).status;
    expect(await get("", bad)).toBe(401);
    expect(await get("?token=wrong")).toBe(401);
    // As from another machine: no loopback shortcut.
    const remote = { host: "pod.example:4242" };
    expect(await get("", remote)).toBe(401);
    expect(await get(`?token=${OWNER_TOKEN}`, remote)).toBe(200);
    expect(await get(`?token=${MESH_TOKEN}`, remote)).toBe(200);
    expect(await get("", { ...remote, authorization: `Bearer ${OWNER_TOKEN}` })).toBe(200);
  });

  test("bad input: missing file, empty file, oversize, unknown and traversal ids", async () => {
    expect(await upload(undefined, undefined, undefined, { name: "x" })).toMatchObject({ status: 400, body: { error: "missing file" } });
    expect((await upload(new Blob([]), "empty.txt")).status).toBe(400);
    expect((await fetch(`${t.url}/api/attachments/upload`, { method: "POST", headers: AUTH, body: "not multipart" })).status).toBe(400);
    const big = await upload(new Blob([new Uint8Array(MAX_ATTACHMENT_BYTES + 1)]), "big.bin");
    expect(big.status).toBe(413);
    expect(big.body.error).toContain("25 MB");
    for (const id of ["att_missing00", "..%2f..%2fetc%2fpasswd", "att_..%2f..%2fx", "%00"]) expect((await fetch(`${t.url}/api/attachments/${id}`, { headers: AUTH })).status).toBe(404);
  });
});

describe("prompt helpers", () => {
  const dir = join(work, "helpers");
  const store = new AttachmentStore(dir);
  const resolve = (a: Attachment) => store.resolve(a);
  const png = (name = "shot.png", bytes: Uint8Array = PNG) => store.save({ bytes, name });
  const message = (id: string, content: string, attachments: Attachment[] = [], extra = {}) =>
    ({ id, threadId: "thr_1", authorType: "owner", authorId: "owner", authorName: "Owner", content, attachments, toolCalls: [], createdAt: "2026-12-22T00:00:00.000Z", ...extra }) as never;
  const core: PromptCore = { podId: "pod_1", podName: () => undefined, runs: { get: () => undefined }, threads: { getMessage: () => undefined } };

  test("the manifest names each file and where to read it", () => {
    const a = png();
    expect(formatMessageAttachments([a], resolve)).toBe(`[Attached image "shot.png" (image/png, ${PNG.length} B) saved at: ${store.get(a.id)!.path}]`);
    expect(formatMessageAttachments([a])).toContain("not available on this pod");
    expect(formatMessageAttachments([{ id: "l", kind: "link", name: "Spec", url: "https://example.com/spec" }], resolve)).toBe('[Attached link "Spec": https://example.com/spec]');
    expect(formatMessageAttachments([{ id: "s", kind: "snippet", name: "log", text: "boom" }], resolve)).toBe('[Attached snippet "log"]\nboom\n[End of "log"]');
    const voice = formatMessageAttachments([{ id: "v", kind: "file", name: "Voice burst", url: `data:audio/mp4;base64,${"A".repeat(5000)}` }], resolve);
    expect(voice.length).toBeLessThan(100);
  });

  test("images are read by their content, within the limit", () => {
    expect(readImageBase64(png(), resolve)).toEqual({ mimeType: "image/png", data: PNG_BASE64 });
    // A JPEG named .png goes out with its real type; providers reject a mismatch.
    const jpeg = png("photo.png", new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 20, 0, 30, 1]));
    expect(readImageBase64(jpeg, resolve)?.mimeType).toBe("image/jpeg");
    expect(readImageBase64(png("fake.png", text("not an image")), resolve)).toBeUndefined();
    expect(readImageBase64(store.save({ bytes: text("<svg/>"), name: "a.svg" }), resolve)).toBeUndefined();
    expect(readImageBase64(png(), resolve, PNG.length - 1)).toBeUndefined();
    expect(readImageBase64({ id: "d", kind: "image", name: "inline", url: `data:image/png;base64,${PNG_BASE64}` }, resolve)).toEqual({ mimeType: "image/png", data: PNG_BASE64 });
    expect(imageDimensions(pngOf(640, 480))).toEqual({ width: 640, height: 480 });
    expect(imageDimensions(new Uint8Array(readFileSync(store.get(jpeg.id)!.path)))).toEqual({ width: 30, height: 20 });
    expect(imageDimensions(PNG.slice(0, 10))).toBeUndefined();
  });

  test("direct-API inlining skips what providers refuse, truncates long text and keeps the newest images", () => {
    const tall = png("page.png", pngOf(1200, 9000));
    const code = store.save({ bytes: text("export const a = 1;"), name: "a.ts", mimeType: "video/mp2t" });
    const long = store.save({ bytes: text("é".repeat(MAX_INLINE_TEXT_BYTES)), name: "long.txt" });
    const binary = store.save({ bytes: new Uint8Array([0, 1, 2, 255]), name: "a.txt" });
    const many = Array.from({ length: MAX_PROMPT_IMAGES + 2 }, () => png());
    const inline = inlineAttachments([{ attachments: [tall, code, long, binary] }, { attachments: many }], resolve);
    expect(inline.has(tall)).toBe(false);
    expect(inline.has(binary)).toBe(false);
    expect(inline.get(code)).toEqual({ type: "text", text: '[Contents of "a.ts"]\nexport const a = 1;\n[End of "a.ts"]' });
    expect((inline.get(long) as { text: string }).text).toContain("…[truncated]");
    expect((inline.get(long) as { text: string }).text).not.toContain("\ufffd");
    expect(many.map((a) => inline.has(a))).toEqual(many.map((_, i) => i >= 2));
    expect(promptImagePaths([{ attachments: many }], resolve)).toEqual(many.slice(2).map((a) => store.get(a.id)!.path));
    expect(promptImagePaths([{ attachments: [png("fake.png", text("nope"))] }], resolve)).toEqual([]);
  });

  test("attachment-only messages reach the prompt", () => {
    const a = png();
    const history = [message("msg_1", "hi"), message("msg_2", "", [a]), message("msg_3", "")];
    const role = { id: "agt_1" } as never;
    const thread = { id: "thr_1" } as never;
    for (const cursor of [newCursor(), { seen: new Set(["msg_1"]), runs: new Set<string>() }]) {
      const out = promptLines({ history, role, thread }, cursor, core, resolve);
      expect(out.at(-1)).toBe(`[msg_2] Owner (owner): ${formatMessageAttachments([a], resolve)}`);
      expect(out.join("\n")).not.toContain("msg_3");
    }
    expect(steeringLine(message("msg_2", "see this", [a]), resolve)).toBe(`[msg_2] Owner (owner): see this\n${formatMessageAttachments([a], resolve)}`);
  });
});

describe("direct API providers", () => {
  const messages = [{ role: "user" as const, content: [{ type: "text", text: "look" }, { type: "image", mimeType: "image/png", data: "QUJD" }] satisfies LlmBlock[] }];
  async function bodyOf(provider: LlmProvider, config: Partial<ModelConfig>): Promise<any> {
    let body: unknown;
    const fake = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response("stop", { status: 400 });
    }) as unknown as typeof fetch;
    await provider.complete({ config: { model: "m", ...config } as ModelConfig, system: "s", messages, tools: [] }, { apiKey: "k", fetch: fake }).catch(() => {});
    return body;
  }

  test("each sends the image in its own format", async () => {
    const url = "data:image/png;base64,QUJD";
    expect((await bodyOf(new AnthropicProvider(), { provider: "anthropic" })).messages[0].content[1])
      .toMatchObject({ type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } });
    expect((await bodyOf(new OpenAIResponsesProvider(), { provider: "openai" })).input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "look" }, { type: "input_image", image_url: url }] },
    ]);
    expect((await bodyOf(new ChatCompletionsProvider("openrouter"), { provider: "openrouter" })).messages[1]).toEqual({
      role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url } }],
    });
    expect((await bodyOf(new GeminiProvider(), { provider: "gemini" })).contents[0].parts).toEqual([
      { text: "look" }, { inlineData: { mimeType: "image/png", data: "QUJD" } },
    ]);
  });
});

describe("delivery to every harness", () => {
  const template = (modelConfig: Partial<ModelConfig>): AgentRoleTemplate => ({
    ...helmAgentTemplate(),
    modelConfig: { provider: "acp", model: "default", acpCwd: work, ...modelConfig } as ModelConfig,
    allowedTools: [...ACP_DEFAULT_ALLOWED_TOOLS],
  });
  const use = (tpl: AgentRoleTemplate, harness: string) => expect(t.daemon.runtime.harnessFor(t.daemon.core.upsertRole({ role: tpl }).role)).toBe(harness);
  const newChat = () => t.daemon.core.createThread({ kind: "side_chat", title: "shot.png" });
  const send = (threadId: string, content: string, attachments: Attachment[]) =>
    t.rpc("threads.send", { threadId, content, attachments }) as Promise<{ message: { id: string }; runId: string; steered?: boolean }>;
  const finish = async (runId: string) => expect((await t.daemon.runtime.waitForRun(runId, undefined, 15_000)).status).toBe("completed");

  test("direct API: image and text parts, also when steered into a running turn; the title stays", async () => {
    use(helmAgentTemplate(), "direct-api:anthropic");
    const chat = newChat();
    const [image, notes] = [await uploadPng(), (await upload(new Blob(["remember the milk"], { type: "text/plain" }), "notes.txt")).body.attachment];
    const { runId } = await send(chat.id, "", [image, notes]);
    await finish(runId);
    const content = t.llm.requests.at(-1)!.messages.at(-1)!.content;
    expect(content[0]).toMatchObject({ type: "text", text: expect.stringContaining(`saved at: ${pathOf(image)}]`) });
    expect(content).toContainEqual({ type: "image", mimeType: "image/png", data: PNG_BASE64 });
    expect(content).toContainEqual({ type: "text", text: '[Contents of "notes.txt"]\nremember the milk\n[End of "notes.txt"]' });
    await t.daemon.chatTitler.waitForIdle();
    expect(t.daemon.core.getThread(chat.id)?.title).toBe("shot.png");

    gate = new Promise((r) => (openGate = r));
    try {
      const calls = t.llm.requests.length;
      const running = await t.rpc("threads.send", { threadId: chat.id, content: "and now?" });
      await until(() => t.llm.requests.length > calls);
      const second = await uploadPng("second.png");
      expect((await send(chat.id, "", [second])).steered).toBe(true);
      openGate();
      await finish(running.runId);
      const steered = t.llm.requests.at(-1)!.messages.at(-1)!.content;
      expect(steered.at(-1)).toEqual({ type: "image", mimeType: "image/png", data: PNG_BASE64 });
      expect(JSON.stringify(steered.at(-2))).toContain("second.png");
    } finally {
      openGate();
      gate = undefined;
    }
  });

  test("run.dispatch starts the main chat from files alone", async () => {
    use(helmAgentTemplate(), "direct-api:anthropic");
    const image = await uploadPng();
    const { runId, threadId, messageId } = await t.rpc("run.dispatch", { content: "", attachments: [image] });
    await finish(runId);
    expect(t.daemon.core.threads.getMessage(messageId)).toMatchObject({ threadId, content: "", attachments: [image] });
  });

  test("codex app-server: `localImage` inputs on turn/start and turn/steer", async () => {
    use(template({ acpPreset: "codex-acp", model: "mock-large" }), "codex-app-server");
    const chat = newChat();
    const image = await uploadPng();
    await finish((await send(chat.id, "", [image])).runId);
    const input = inbound(CODEX_LOG, "turn/start").at(-1).m.params.input;
    expect(input[0]).toMatchObject({ type: "text", text: expect.stringContaining(`saved at: ${pathOf(image)}]`) });
    expect(input.slice(1)).toEqual([{ type: "localImage", path: pathOf(image) }]);

    const slow = await t.rpc("threads.send", { threadId: chat.id, content: "SLOW please" });
    await until(() => inbound(CODEX_LOG, "turn/start").length === 2);
    // Only the new message's files are sent on a later turn.
    expect(inbound(CODEX_LOG, "turn/start").at(-1).m.params.input).toHaveLength(1);
    await sleep(100);
    const second = await uploadPng("second.png");
    expect((await send(chat.id, "", [second])).steered).toBe(true);
    await until(() => inbound(CODEX_LOG, "turn/steer").length === 1);
    expect(inbound(CODEX_LOG, "turn/steer")[0].m.params.input).toEqual([
      { type: "text", text: expect.stringContaining(pathOf(second)), text_elements: [] }, { type: "localImage", path: pathOf(second) },
    ]);
    await finish(slow.runId); // the steer completes the mock's SLOW turn
  });

  test("generic ACP: `image` content blocks next to the path", async () => {
    use(template({ acpPreset: "custom", acpCommand: process.execPath, acpArgs: [MOCK_ACP], model: "mock-large" }), "acp");
    const chat = newChat();
    const image = await uploadPng();
    await finish((await send(chat.id, "what is this?", [image])).runId);
    const prompt = inbound(ACP_LOG, "session/prompt").at(-1).m.params.prompt as { type: string; text?: string }[];
    expect(prompt.at(-1)).toEqual({ type: "image", data: PNG_BASE64, mimeType: "image/png" } as never);
    expect(prompt.at(-2)!.text).toContain(`what is this?\n[Attached image "shot.png"`);
    expect(prompt.at(-2)!.text).toContain(pathOf(image));
  });

  test("claude CLI: the path and a note to read it, only when there are files", async () => {
    use(template({ acpPreset: "claude-acp" }), "claude-cli");
    const image = await uploadPng();
    await finish((await send(newChat().id, "", [image])).runId);
    expect(lines(CLAUDE_LOG).at(-1).stdin).toContain(`saved at: ${pathOf(image)}]`);
    expect(lines(CLAUDE_LOG).at(-1).stdin).toEndWith(CLAUDE_ATTACHMENT_NOTE);
    await finish((await t.rpc("threads.send", { threadId: newChat().id, content: "plain" })).runId);
    expect(lines(CLAUDE_LOG).at(-1).stdin).not.toContain("Read tool on these");
  });

  test("an in-memory pod removes its temporary attachments on stop", async () => {
    const other = await startDaemon();
    other.daemon.attachments.save({ bytes: PNG, name: "a.png" });
    expect(existsSync(other.daemon.attachments.dir)).toBe(true);
    await other.stop();
    expect(existsSync(other.daemon.attachments.dir)).toBe(false);
  });
});
