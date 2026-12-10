import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "@helm/core";
import { ToolRegistry } from "../agents/tool-registry";
import { SecretStore } from "../secrets";
import {
  applyDictationSnippets, buildPolishPrompt, DictationService, normalizeSarvamLanguage, pcm16ToWav, registerDictationTools, resamplePcm16,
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

  test("Gemini Transcribe 1 transcribes and polishes in a single call with x-goog-api-key header", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      let reqUrl = "";
      let reqKeyHeader = "";
      let reqBody = "";
      const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        reqUrl = String(input);
        reqKeyHeader = (init?.headers as Record<string, string>)["x-goog-api-key"] ?? "";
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
      expect(reqUrl).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-transcribe-1:generateContent");
      expect(reqKeyHeader).toBe("gem_test");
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

      // Test live Sarvam Realtime WS streaming (16kHz linear16 -> audio_input -> flush -> transcript.partial/final -> done)
      svc.setConfig({ dictionary: ["NoScrubs", "helmd"], streaming: true });
      let connectedUrl = "";
      let connectedHeaders: Record<string, string> = {};
      const clientFrames: Record<string, unknown>[] = [];
      const upstreamSent: string[] = [];
      const handlers: Record<string, Array<(ev: { data?: unknown; message?: string }) => void>> = {};
      const fakeUpstream: UpstreamSocket = {
        readyState: 1,
        send: (data: string) => {
          upstreamSent.push(data);
          const parsed = JSON.parse(data) as { event?: string };
          if (parsed.event === "audio_input") {
            for (const fn of handlers.message ?? []) {
              fn({ data: JSON.stringify({ event: "transcript.partial", transcript: "streamed Indian" }) });
            }
          }
          if (parsed.event === "flush") {
            for (const fn of handlers.message ?? []) {
              fn({ data: JSON.stringify({ event: "transcript.final", transcript: "streamed Indian English works fast" }) });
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
        (url, headers) => { connectedUrl = url; connectedHeaders = headers; return fakeUpstream; },
      );
      await streamSession.handleMessage(JSON.stringify({ type: "start", entryId: "dct_stream_1", appName: "Slack" }));
      for (const fn of handlers.open ?? []) fn({});
      await streamSession.handleMessage(new Uint8Array(640));
      await streamSession.handleMessage(JSON.stringify({ type: "stop", durationMs: 2500 }));

      expect(connectedUrl).toContain("wss://api.sarvam.ai/speech-to-text-realtime/ws?");
      expect(connectedUrl).toContain("encoding=linear16");
      expect(connectedUrl).toContain("endpointing=vad");
      expect(connectedUrl).toContain("keyterms=");
      // Exactly one api-subscription-key header (sending both Title-Case and lowercase causes Bun/HTTP to join them as "key, key" -> Invalid subscription key).
      expect(Object.keys(connectedHeaders)).toEqual(["api-subscription-key"]);
      expect(connectedHeaders["api-subscription-key"]).toBe("sarvam_test_key");
      expect(upstreamSent.some((s) => s.includes('"event":"audio_input"'))).toBe(true);
      expect(upstreamSent.some((s) => s.includes('"event":"flush"'))).toBe(true);
      expect(clientFrames.some((f) => f.type === "ready" && f.provider === "sarvam")).toBe(true);
      expect(clientFrames.some((f) => f.type === "partial" && f.text === "streamed Indian")).toBe(true);
      const done = clientFrames.find((f) => f.type === "done") as { result?: { text: string; provider: string } } | undefined;
      expect(done?.result).toMatchObject({ text: "streamed Indian English works fast", provider: "sarvam" });
    } finally {
      core.close();
    }
  });

  test("Sarvam AI automatically uses Batch API (/speech-to-text/job/v1) for recordings > 30s and on 400 duration fallback", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      const steps: string[] = [];
      let statusPolls = 0;
      let blobTypeHeader = "";
      let rejectSyncOnce = false;

      const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        steps.push(`${method} ${url}`);

        if (url === "https://api.sarvam.ai/speech-to-text" && rejectSyncOnce) {
          rejectSyncOnce = false;
          return new Response(JSON.stringify({
            error: { message: "Audio duration exceeds the maximum limit of 30 seconds. Please use the batch API for longer audio files.", code: "invalid_request_error" },
          }), { status: 400, headers: { "content-type": "application/json" } });
        }
        if (url === "https://api.sarvam.ai/speech-to-text/job/v1" && method === "POST") {
          return new Response(JSON.stringify({ job_id: "job_long_1", storage_container_type: "Azure_V1", job_state: "Accepted" }), {
            status: 202, headers: { "content-type": "application/json" },
          });
        }
        if (url === "https://api.sarvam.ai/speech-to-text/job/v1/upload-files" && method === "POST") {
          return new Response(JSON.stringify({
            job_id: "job_long_1",
            storage_container_type: "Azure_V1",
            upload_urls: { "dictation.webm": { file_url: "https://sarvam.blob.core.windows.net/in/dictation.webm?sas=1" } },
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.startsWith("https://sarvam.blob.core.windows.net/in/") && method === "PUT") {
          blobTypeHeader = (init?.headers as Record<string, string>)["x-ms-blob-type"] ?? "";
          return new Response("", { status: 201 });
        }
        if (url === "https://api.sarvam.ai/speech-to-text/job/v1/job_long_1/start" && method === "POST") {
          return new Response(JSON.stringify({ job_id: "job_long_1", job_state: "Running" }), {
            status: 200, headers: { "content-type": "application/json" },
          });
        }
        if (url === "https://api.sarvam.ai/speech-to-text/job/v1/job_long_1/status" && method === "GET") {
          statusPolls++;
          if (statusPolls === 1) {
            return new Response(JSON.stringify({ job_id: "job_long_1", job_state: "Running" }), {
              status: 200, headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify({
            job_id: "job_long_1",
            job_state: "Completed",
            job_details: [{ file_name: "dictation.webm", status: "Completed", outputs: [{ file_name: "0.json" }] }],
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url === "https://api.sarvam.ai/speech-to-text/job/v1/download-files" && method === "POST") {
          return new Response(JSON.stringify({
            job_id: "job_long_1",
            download_urls: { "0.json": { file_url: "https://sarvam.blob.core.windows.net/out/0.json?sas=2" } },
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.startsWith("https://sarvam.blob.core.windows.net/out/") && method === "GET") {
          return new Response(JSON.stringify({ transcript: "sixty five second recording transcribed cleanly via batch api", language_code: "en-IN" }), {
            status: 200, headers: { "content-type": "application/json" },
          });
        }
        return new Response(`unexpected ${method} ${url}`, { status: 500 });
      }) as typeof fetch;

      const svc = new DictationService({
        core, secrets: new SecretStore(undefined, {}), env: { SARVAM_API_KEY: "sarvam_test_key" }, fetch: mockFetch, batchPollIntervalMs: 5,
      });

      // 1. Recording with durationMs > 28s goes straight to Batch API without hitting the 30s sync endpoint.
      const longRes = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm;codecs=opus", durationMs: 65_273, rawOnly: true });
      expect(longRes.text).toBe("sixty five second recording transcribed cleanly via batch api");
      expect(blobTypeHeader).toBe("BlockBlob");
      expect(steps[0]).toBe("POST https://api.sarvam.ai/speech-to-text/job/v1");
      expect(steps).not.toContain("POST https://api.sarvam.ai/speech-to-text");

      // 2. Underreported durationMs (e.g. 0) that gets 400 "exceeds 30 seconds" seamlessly falls back to Batch API.
      steps.length = 0;
      statusPolls = 0;
      rejectSyncOnce = true;
      const fallbackRes = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 0, rawOnly: true });
      expect(fallbackRes.text).toBe("sixty five second recording transcribed cleanly via batch api");
      expect(steps[0]).toBe("POST https://api.sarvam.ai/speech-to-text");
      expect(steps[1]).toBe("POST https://api.sarvam.ai/speech-to-text/job/v1");
    } finally {
      core.close();
    }
  });

  test("OpenAI uses gpt-transcribe for REST, gpt-6-luna for polish, and gpt-live-transcribe (24kHz PCM) for Realtime WS streaming", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      const pcm24 = resamplePcm16(new Uint8Array(320), 16_000, 24_000); // 160 samples @ 16kHz -> 240 samples @ 24kHz = 480 bytes
      expect(pcm24.byteLength).toBe(480);

      let restModel = "";
      let polishModel = "";
      const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://api.openai.com/v1/audio/transcriptions") {
          restModel = String((init?.body as FormData).get("model") ?? "");
          return new Response(JSON.stringify({ text: "ship the release" }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url === "https://api.openai.com/v1/chat/completions") {
          polishModel = (JSON.parse(String(init?.body)) as { model: string }).model;
          return new Response(JSON.stringify({ choices: [{ message: { content: "Ship the release." } }] }), {
            status: 200, headers: { "content-type": "application/json" },
          });
        }
        return new Response("unexpected", { status: 500 });
      }) as typeof fetch;

      const svc = new DictationService({
        core, secrets: new SecretStore(undefined, {}), env: { OPENAI_API_KEY: "sk_test" }, fetch: mockFetch,
      });
      const status = svc.getStatus();
      expect(status.activeProvider).toBe("openai");
      expect(status.providers.find((p) => p.id === "openai")?.supportsStreaming).toBe(true);

      const restRes = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 1400 });
      expect(restModel).toBe("gpt-transcribe");
      expect(polishModel).toBe("gpt-6-luna");
      expect(restRes.text).toBe("Ship the release.");

      // Test OpenAI Realtime live transcription session (`wss://api.openai.com/v1/realtime?intent=transcription`)
      svc.setConfig({ streaming: true });
      let wsUrl = "";
      let authHeader = "";
      const clientFrames: Record<string, unknown>[] = [];
      const upstreamSent: Record<string, unknown>[] = [];
      const handlers: Record<string, Array<(ev: { data?: unknown; message?: string }) => void>> = {};
      const fakeUpstream: UpstreamSocket = {
        readyState: 1,
        send: (data: string) => {
          const parsed = JSON.parse(data) as Record<string, unknown>;
          upstreamSent.push(parsed);
          if (parsed.type === "input_audio_buffer.append") {
            for (const fn of handlers.message ?? []) {
              fn({ data: JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta: "hello " }) });
            }
          }
          if (parsed.type === "input_audio_buffer.commit") {
            for (const fn of handlers.message ?? []) {
              fn({ data: JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", transcript: "hello realtime" }) });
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
        (url, headers) => { wsUrl = url; authHeader = headers.Authorization ?? ""; return fakeUpstream; },
      );
      await streamSession.handleMessage(JSON.stringify({ type: "start", entryId: "dct_oai_1", appName: "Slack" }));
      for (const fn of handlers.open ?? []) fn({});
      await streamSession.handleMessage(new Uint8Array(320));
      await streamSession.handleMessage(JSON.stringify({ type: "stop", durationMs: 1800 }));

      expect(wsUrl).toBe("wss://api.openai.com/v1/realtime?intent=transcription");
      expect(authHeader).toBe("Bearer sk_test");
      expect(upstreamSent[0]).toMatchObject({
        type: "session.update",
        session: {
          type: "transcription",
          audio: { input: { format: { type: "audio/pcm", rate: 24000 }, transcription: { model: "gpt-live-transcribe" }, turn_detection: null } },
        },
      });
      expect(upstreamSent.some((m) => m.type === "input_audio_buffer.append")).toBe(true);
      expect(upstreamSent.some((m) => m.type === "input_audio_buffer.commit")).toBe(true);
      expect(clientFrames.some((f) => f.type === "partial" && f.text === "hello")).toBe(true);
      const done = clientFrames.find((f) => f.type === "done") as { result?: { text: string; provider: string } } | undefined;
      expect(done?.result).toMatchObject({ provider: "openai" });
    } finally {
      core.close();
    }
  });

  test("Gemini Transcribe 1 sends native audioTranscriptionConfig (SMART/VERBATIM + customVocabulary) and Vaani Sarvam honors sarvamMode + utterance_idx", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      let capturedBody: Record<string, any> | undefined;
      const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Shipped NoScrubs on Helm." }] } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const svc = new DictationService({
        core,
        secrets: new SecretStore(undefined, {}),
        env: { GEMINI_API_KEY: "gem_test_key" },
        fetch: mockFetch,
      });
      svc.setConfig({ provider: "gemini", dictionary: ["NoScrubs", "Helm"], geminiMode: "SMART", language: "en-IN" });
      const res = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 2200 });
      expect(res.text).toBe("Shipped NoScrubs on Helm.");
      expect(capturedBody?.generationConfig?.audioTranscriptionConfig).toEqual({
        mode: "SMART",
        languageCodes: ["en-IN"],
        customVocabulary: ["NoScrubs", "Helm"],
      });

      // Raw-only flips Gemini Transcribe 1 mode to VERBATIM
      await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 1200, rawOnly: true });
      expect(capturedBody?.generationConfig?.audioTranscriptionConfig?.mode).toBe("VERBATIM");

      // Vaani SarvamProtocol: default sarvamMode=translit, stream_type=balanced, utterance_idx accumulator
      const sarvamSvc = new DictationService({
        core,
        secrets: new SecretStore(undefined, {}),
        env: { SARVAM_API_KEY: "sarvam_test_key" },
        fetch: mockFetch,
      });
      sarvamSvc.setConfig({ provider: "sarvam", sarvamMode: "translit", dictionary: ["Vaani"], recognitionHints: true, polish: false, streaming: true });
      const target = sarvamSvc.getStreamingTarget();
      expect(target?.provider).toBe("sarvam");
      expect(target?.wsUrl).toContain("mode=translit");
      expect(target?.wsUrl).toContain("stream_type=balanced");
      expect(target?.wsUrl).toContain("model=saaras%3Av4");

      const clientFrames: Array<Record<string, unknown>> = [];
      const handlers: Record<string, Array<(ev: { data?: unknown }) => void>> = {};
      const fakeUpstream: UpstreamSocket = {
        readyState: 1,
        send: (raw) => {
          const msg = JSON.parse(raw) as { event?: string };
          if (msg.event === "audio_input") {
            for (const fn of handlers.message ?? []) {
              fn({ data: JSON.stringify({ event: "transcript.partial", utterance_idx: 0, text: "aaj hum" }) });
              fn({ data: JSON.stringify({ event: "transcript.final", utterance_idx: 0, text: "aaj hum Helm ship kar rahe hain" }) });
              fn({ data: JSON.stringify({ event: "transcript.final", utterance_idx: 1, text: "with Vaani setup" }) });
            }
          } else if (msg.event === "flush") {
            for (const fn of handlers.message ?? []) fn({ data: JSON.stringify({ event: "session.end" }) });
          }
        },
        close: () => {},
        addEventListener: (ev, fn) => { (handlers[ev] ??= []).push(fn); },
      };
      const streamSession = new DictationStreamSession(
        { send: (s) => clientFrames.push(JSON.parse(s) as Record<string, unknown>), close: () => {} },
        sarvamSvc,
        undefined,
        () => fakeUpstream,
      );
      await streamSession.handleMessage(JSON.stringify({ type: "start", entryId: "dct_vaani_1" }));
      for (const fn of handlers.open ?? []) fn({});
      await streamSession.handleMessage(new Uint8Array(640));
      await streamSession.handleMessage(JSON.stringify({ type: "stop", durationMs: 2100 }));
      const done = clientFrames.find((f) => f.type === "done") as { result?: { text: string } } | undefined;
      expect(done?.result?.text).toBe("aaj hum Helm ship kar rahe hain with Vaani setup");
    } finally {
      core.close();
    }
  });
});
