import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "@helm/core";
import { ToolRegistry } from "../agents/tool-registry";
import { SecretStore } from "../secrets";
import {
  applyDictationSnippets, buildPolishPrompt, DictationService, normalizeSarvamLanguage, pcm16ToWav, registerDictationTools,
} from "../dictation/service";
import { DictationStreamSession, type UpstreamSocket } from "../dictation/stream";
import { isInternalHelmTool } from "../policy/decision-model";

const SAMPLE_AUDIO = Buffer.from("fake-webm-audio").toString("base64");

describe("Helm Dictation service", () => {
  test("applyDictationSnippets replaces triggers case-insensitively at word boundaries", () => {
    const out = applyDictationSnippets("Send them my cal link and check my CAL link please", [
      { trigger: "my cal link", replacement: "https://cal.com/sudhanshu" },
    ]);
    expect(out).toBe("Send them https://cal.com/sudhanshu and check https://cal.com/sudhanshu please");
  });

  test("buildPolishPrompt embeds dictionary vocabulary and active app context", () => {
    const prompt = buildPolishPrompt({ dictionary: ["NoScrubs", "helmd", "T3 Code"] }, "Slack");
    expect(prompt).toContain("Target app: Slack");
    expect(prompt).toContain("NoScrubs, helmd, T3 Code");
  });

  test("auto-detects Groq Whisper + polishes transcript + persists history", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      const calls: { url: string; body: unknown }[] = [];
      const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, body: init?.body });
        if (url.includes("/audio/transcriptions")) {
          return new Response(JSON.stringify({ text: "um lets deploy noscrubs to jalebi actually make that tomorrow and send my cal" }), {
            status: 200, headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/chat/completions")) {
          return new Response(JSON.stringify({
            choices: [{ message: { content: "Let's deploy NoScrubs to jalebi tomorrow and send https://cal.com/sudhanshu." } }],
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response("unexpected", { status: 500 });
      }) as typeof fetch;

      const secrets = new SecretStore(undefined, {});
      const svc = new DictationService({
        core, secrets, env: { GROQ_API_KEY: "gsk_test" }, fetch: mockFetch,
      });

      const status = svc.getStatus();
      expect(status.ready).toBe(true);
      expect(status.activeProvider).toBe("groq");
      expect(status.polishAvailable).toBe(true);

      svc.setConfig({
        dictionary: ["NoScrubs", "jalebi"],
        snippets: [{ trigger: "my cal", replacement: "https://cal.com/sudhanshu" }],
      });

      const res = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm;codecs=opus", durationMs: 2400, appName: "Slack" });
      expect(res.provider).toBe("groq");
      expect(res.polished).toBe(true);
      expect(res.text).toBe("Let's deploy NoScrubs to jalebi tomorrow and send https://cal.com/sudhanshu.");
      expect(calls).toHaveLength(2);
      expect(calls[0]!.url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
      expect(calls[1]!.url).toBe("https://api.groq.com/openai/v1/chat/completions");

      // History persisted & clearable
      expect(svc.getHistory()).toHaveLength(1);
      expect(svc.getHistory()[0]?.appName).toBe("Slack");
      svc.clearHistory();
      expect(svc.getHistory()).toEqual([]);
    } finally {
      core.close();
    }
  });

  test("Gemini Audio transcribes and polishes in a single multimodal call", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      let reqBody = "";
      const mockFetch: typeof fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        reqBody = String(init?.body ?? "");
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Shipped the Helm dictation feature." }] } }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      const svc = new DictationService({
        core, secrets: new SecretStore(undefined, {}), env: { GEMINI_API_KEY: "gem_test" }, fetch: mockFetch,
      });
      const res = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 1200 });
      expect(res.provider).toBe("gemini");
      expect(res.polished).toBe(true);
      expect(res.text).toBe("Shipped the Helm dictation feature.");
      expect(reqBody).toContain(SAMPLE_AUDIO);
    } finally {
      core.close();
    }
  });

  test("falls back gracefully to raw transcript when polish fails", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
        if (String(input).includes("/audio/transcriptions")) {
          return new Response(JSON.stringify({ text: "raw dictated words" }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response("rate limited", { status: 429 });
      }) as typeof fetch;

      const svc = new DictationService({
        core, secrets: new SecretStore(undefined, {}), env: { OPENAI_API_KEY: "sk_test" }, fetch: mockFetch,
      });
      const res = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 900 });
      expect(res.text).toBe("raw dictated words");
      expect(res.polished).toBe(false);
    } finally {
      core.close();
    }
  });

  test("errors clearly when no dictation provider is configured", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      const svc = new DictationService({ core, secrets: new SecretStore(undefined, {}), env: { PATH: "/nonexistent" } });
      expect(svc.getStatus().ready).toBe(false);
      await expect(svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 500 }))
        .rejects.toThrow("No dictation engine is configured");
    } finally {
      core.close();
    }
  });

  test("spools audio to disk before remote call, saves failed entry on outage, and recovers via retry + agent tools", async () => {
    const core = new HelmCore({ path: ":memory:" });
    const dataDir = mkdtempSync(join(tmpdir(), "helm-dictation-spool-"));
    try {
      let offline = true;
      const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
        if (offline) throw new Error("fetch failed: ECONNRESET");
        if (String(input).includes("/audio/transcriptions")) {
          return new Response(JSON.stringify({ text: "ten minute recording safely recovered" }), {
            status: 200, headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({
          choices: [{ message: { content: "Ten-minute recording safely recovered." } }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      const svc = new DictationService({
        core, secrets: new SecretStore(undefined, {}), dataDir, env: { GROQ_API_KEY: "gsk_test" }, fetch: mockFetch, retryDelayMs: 5,
      });

      await expect(svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 600_000, appName: "Notes" }))
        .rejects.toThrow("ECONNRESET");

      // Audio was spooled and failed entry saved — nothing was lost!
      const failed = svc.getHistory()[0]!;
      expect(failed.status).toBe("failed");
      expect(failed.durationMs).toBe(600_000);
      expect(failed.audioPath && existsSync(failed.audioPath)).toBe(true);

      // Register internal agent tools & verify they are exempt from routine approval gating
      const tools = new ToolRegistry(core);
      registerDictationTools(tools, svc);
      expect(isInternalHelmTool("helm.dictation.list")).toBe(true);
      expect(isInternalHelmTool("helm.dictation.get")).toBe(true);
      expect(isInternalHelmTool("helm.dictation.retry")).toBe(true);
      expect(isInternalHelmTool("helm.dictation.dictionary_add")).toBe(true);

      const ownerCtx = { requester: { type: "owner" as const, id: "owner", name: "Owner" } };
      const listed = await tools.invoke("helm_dictation_list", { status: "failed" }, ownerCtx);
      expect(listed.status).toBe("ok");
      if (listed.status === "ok") expect((listed.output as { items: unknown[] }).items).toHaveLength(1);

      // Internet comes back: agent retries the failed recording directly from saved audio on disk!
      offline = false;
      const recovered = await tools.invoke("helm_dictation_retry", { id: failed.id }, ownerCtx);
      expect(recovered.status).toBe("ok");
      if (recovered.status === "ok") expect((recovered.output as { text: string }).text).toBe("Ten-minute recording safely recovered.");

      const fetched = await tools.invoke("helm_dictation_get", { id: failed.id }, ownerCtx);
      expect(fetched.status).toBe("ok");
      if (fetched.status === "ok") {
        expect((fetched.output as { entry: { status: string; text: string } }).entry).toMatchObject({
          status: "completed",
          text: "Ten-minute recording safely recovered.",
        });
      }

      const dictRes = await tools.invoke("helm_dictation_dictionary_add", { terms: ["NoScrubs", "helmd"] }, ownerCtx);
      expect(dictRes.status).toBe("ok");
      expect(svc.getConfig().dictionary).toEqual(["NoScrubs", "helmd"]);
    } finally {
      core.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("Sarvam AI REST & live WebSocket streaming work with en-IN default, WAV PCM framing, and polish", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      expect(normalizeSarvamLanguage(undefined)).toBe("en-IN");
      expect(normalizeSarvamLanguage("en")).toBe("en-IN");
      expect(normalizeSarvamLanguage("hi")).toBe("hi-IN");
      expect(normalizeSarvamLanguage("auto")).toBe("unknown");

      const wav = pcm16ToWav(new Uint8Array([0, 0, 1, 0]), 16000);
      expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
      expect(wav.byteLength).toBe(48);

      let sarvamHeader = "";
      const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://api.sarvam.ai/speech-to-text") {
          sarvamHeader = (init?.headers as Record<string, string>)["api-subscription-key"] ?? "";
          return new Response(JSON.stringify({ request_id: "req_1", transcript: "deploy noscrubs now", language_code: "en-IN" }), {
            status: 200, headers: { "content-type": "application/json" },
          });
        }
        return new Response("unexpected", { status: 500 });
      }) as typeof fetch;

      const svc = new DictationService({
        core, secrets: new SecretStore(undefined, {}), env: { SARVAM_API_KEY: "sarvam_test_key" }, fetch: mockFetch,
      });
      const status = svc.getStatus();
      expect(status.ready).toBe(true);
      expect(status.activeProvider).toBe("sarvam");
      expect(status.providers.find((p) => p.id === "sarvam")).toMatchObject({ secretName: "sarvam_api_key", supportsStreaming: true, available: true });

      const restRes = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 1800, rawOnly: true });
      expect(sarvamHeader).toBe("sarvam_test_key");
      expect(restRes.provider).toBe("sarvam");
      expect(restRes.text).toBe("deploy noscrubs now");

      // Test live WebSocket streaming session (PCM -> WAV -> Sarvam WS -> flush -> done)
      const clientFrames: Record<string, unknown>[] = [];
      const upstreamSent: string[] = [];
      const handlers: Record<string, Array<(ev: { data?: unknown; message?: string }) => void>> = {};
      const fakeUpstream: UpstreamSocket = {
        readyState: 1,
        send: (data: string) => {
          upstreamSent.push(data);
          const parsed = JSON.parse(data) as { type?: string };
          if (parsed.type === "flush") {
            for (const fn of handlers.message ?? []) {
              fn({ data: JSON.stringify({ type: "data", data: { transcript: "streamed Indian English works fast" } }) });
            }
          }
        },
        close: () => {},
        addEventListener: (ev, fn) => { (handlers[ev] ??= []).push(fn); },
      };

      const streamSession = new DictationStreamSession(
        { send: (s) => clientFrames.push(JSON.parse(s) as Record<string, unknown>), close: () => {} },
        svc,
        undefined,
        () => fakeUpstream,
      );
      await streamSession.handleMessage(JSON.stringify({ type: "start", entryId: "dct_stream_1", appName: "Slack" }));
      for (const fn of handlers.open ?? []) fn({});
      await streamSession.handleMessage(new Uint8Array(640));
      await streamSession.handleMessage(JSON.stringify({ type: "stop", durationMs: 2500 }));

      expect(upstreamSent.some((s) => s.includes('"encoding":"audio/wav"'))).toBe(true);
      expect(upstreamSent.some((s) => s.includes('"type":"flush"'))).toBe(true);
      expect(clientFrames.some((f) => f.type === "ready" && f.provider === "sarvam")).toBe(true);
      expect(clientFrames.some((f) => f.type === "partial" && f.text === "streamed Indian English works fast")).toBe(true);
      const done = clientFrames.find((f) => f.type === "done") as { result?: { text: string; provider: string } } | undefined;
      expect(done?.result).toMatchObject({ text: "streamed Indian English works fast", provider: "sarvam" });
    } finally {
      core.close();
    }
  });
});
