import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "@helm/core";
import type { DictationConfigPatch } from "@helm/protocol";
import { ToolRegistry } from "../agents/tool-registry";
import { SecretStore } from "../secrets";
import {
  applyDictationSnippets, buildPolishPrompt, DictationService, geminiThinkingConfig, normalizeSarvamLanguage, registerDictationTools,
} from "../dictation/service";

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

      // Register internal agent tools
      const tools = new ToolRegistry(core);
      registerDictationTools(tools, svc);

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

  test("Sarvam AI REST sends one key header, the en-IN default and the chosen sarvamMode", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      expect(normalizeSarvamLanguage(undefined)).toBe("en-IN");
      expect(normalizeSarvamLanguage("en")).toBe("en-IN");
      expect(normalizeSarvamLanguage("hi")).toBe("hi-IN");
      expect(normalizeSarvamLanguage("auto")).toBe("unknown");

      let sarvamHeaders: Record<string, string> = {};
      let sarvamForm = new FormData();
      const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://api.sarvam.ai/speech-to-text") {
          sarvamHeaders = init?.headers as Record<string, string>;
          sarvamForm = init?.body as FormData;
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
      expect(status.providers.find((p) => p.id === "sarvam")).toMatchObject({ secretName: "sarvam_api_key", available: true });

      const restRes = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 1800, rawOnly: true });
      // Exactly one key header: Title-Case and lowercase together are joined as "key, key", which Sarvam rejects.
      expect(sarvamHeaders).toEqual({ "api-subscription-key": "sarvam_test_key" });
      expect(sarvamForm.get("model")).toBe("saaras:v4");
      expect(sarvamForm.get("language_code")).toBe("en-IN");
      expect(sarvamForm.get("mode")).toBe("translit");
      expect(restRes.provider).toBe("sarvam");
      expect(restRes.text).toBe("deploy noscrubs now");

      svc.setConfig({ sarvamMode: "codemix", language: "hi" });
      await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 1800, rawOnly: true });
      expect(sarvamForm.get("mode")).toBe("codemix");
      expect(sarvamForm.get("language_code")).toBe("hi-IN");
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

  test("OpenAI uses gpt-transcribe for REST and gpt-6-luna for polish", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      let restModel = "";
      let authHeader = "";
      let polishModel = "";
      const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://api.openai.com/v1/audio/transcriptions") {
          authHeader = (init?.headers as Record<string, string>).Authorization ?? "";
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
      expect(status.providers.find((p) => p.id === "openai")?.available).toBe(true);

      const restRes = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 1400 });
      expect(authHeader).toBe("Bearer sk_test");
      expect(restModel).toBe("gpt-transcribe");
      expect(polishModel).toBe("gpt-6-luna");
      expect(restRes.text).toBe("Ship the release.");
    } finally {
      core.close();
    }
  });

  test("a Hub key that `helm hub setup` put in the shell is no vendor's key", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      const calls: string[] = [];
      const env = { OPENAI_API_KEY: "hk_FROM_SHELL", GEMINI_API_KEY: "hk_FROM_SHELL", ANTHROPIC_API_KEY: "hka_FROM_SHELL" }, secrets = new SecretStore(undefined, env);
      const svc = new DictationService({ core, secrets, env, retryDelayMs: 1, fetch: (async (input: string) => { calls.push(String(input)); return Response.json({ text: "ship it" }); }) as unknown as typeof fetch });
      const { status } = svc.setConfig({ provider: "openai" });
      expect(status.providers.filter((p) => ["openai", "gemini"].includes(p.id)).map((p) => p.available)).toEqual([false, false]);
      expect(status.polishAvailable).toBe(false);
      await expect(svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 1000 })).rejects.toThrow();
      expect(calls).toEqual([]);
    } finally {
      core.close();
    }
  });

  describe("a polish address the person typed", () => {
    const POLISH_URL = "https://polish.other.example/v1";
    const HUB = "https://hub.test/proxy/dictation";

    /** Dictate once with every key this computer could have, and return each request's address and whole header set. */
    async function dictate(opts: { config: DictationConfigPatch; hub: boolean; polishKey?: string; status?: number }) {
      const core = new HelmCore({ path: ":memory:" });
      try {
        const calls: { url: string; auth: string | null; headers: string }[] = [];
        const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          calls.push({ url: String(input), auth: headers.get("authorization"), headers: JSON.stringify([...headers]) });
          if (String(input).endsWith("/audio/transcriptions")) return Response.json({ text: "ship it" });
          return Response.json({ choices: [{ message: { content: "Ship it." } }] }, { status: opts.status ?? 200 });
        }) as typeof fetch;
        const secrets = new SecretStore(undefined, {});
        secrets.set("openai_api_key", "sk-vault");
        if (opts.polishKey) secrets.set("dictation_polish_api_key/https/polish.other.example", opts.polishKey);
        const svc = new DictationService({
          core, secrets, env: { OPENAI_API_KEY: "hk_FROM_SHELL" }, fetch: fetchImpl, retryDelayMs: 1,
          getHubProxyOverride: (p) => opts.hub ? { baseUrl: `${HUB}/${p}/v1`, apiKey: "hk_PERSON" } : undefined,
        });
        const { status } = svc.setConfig({ provider: "openai", ...opts.config });
        const result = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 1000 });
        return { calls, result, status };
      } finally {
        core.close();
      }
    }

    for (const polishProvider of ["openai", "auto"] as const) {
      for (const hub of [true, false]) {
        test(`gets neither the Hub's key nor OpenAI's (${polishProvider}, Hub ${hub ? "on" : "off"})`, async () => {
          const { calls, result, status } = await dictate({ config: { polishProvider, polishBaseUrl: POLISH_URL }, hub });
          expect(calls[0]).toMatchObject(hub
            ? { url: `${HUB}/openai/v1/audio/transcriptions`, auth: "Bearer hk_PERSON" }
            : { url: "https://api.openai.com/v1/audio/transcriptions", auth: "Bearer sk-vault" });
          expect(calls).toHaveLength(2);
          expect(calls[1]!.url).toBe(`${POLISH_URL}/chat/completions`);
          expect(calls[1]!.headers).not.toMatch(/hk_|sk-|authorization/i);
          expect(result.text).toBe("Ship it.");
          expect(status.polishDetail).toContain("polish.other.example (no key)");
        });
      }
    }

    test("gets the key saved for it, and only that address does", async () => {
      const { calls, status } = await dictate({ config: { polishBaseUrl: `${POLISH_URL}/` }, hub: true, polishKey: "own-polish-key" });
      expect(calls.map(({ url, auth }) => ({ url, auth }))).toEqual([
        { url: `${HUB}/openai/v1/audio/transcriptions`, auth: "Bearer hk_PERSON" },
        { url: `${POLISH_URL}/chat/completions`, auth: "Bearer own-polish-key" },
      ]);
      expect(status.polishDetail).toContain("polish.other.example (own key)");
    });

    test("a key saved for one address never goes to another", async () => {
      for (const polishBaseUrl of ["https://new.example/v1", "https://polish.other.example:8443/v1", "http://polish.other.example/v1"]) {
        const { calls } = await dictate({ config: { polishBaseUrl }, hub: false, polishKey: "own-polish-key" });
        expect(calls[1]).toMatchObject({ url: `${polishBaseUrl}/chat/completions`, auth: null });
      }
    });

    test("when it fails, the next engine is asked at its own address with its own key", async () => {
      const { calls } = await dictate({ config: { polishBaseUrl: POLISH_URL }, hub: true, polishKey: "own-polish-key", status: 401 });
      expect(calls.length).toBeGreaterThan(2);
      for (const call of calls) {
        const toHub = call.url.startsWith(`${HUB}/`);
        expect(call.headers.includes("hk_PERSON")).toBe(toHub);
        expect(call.headers.includes("own-polish-key")).toBe(call.url.startsWith(`${POLISH_URL}/`));
      }
    });

    test("OpenAI's own address counts as no address: the Hub or OpenAI polishes as usual", async () => {
      const config = { polishBaseUrl: "https://api.openai.com/v1/" };
      expect((await dictate({ config, hub: true })).calls[1]).toMatchObject({ url: `${HUB}/openai/v1/chat/completions`, auth: "Bearer hk_PERSON" });
      expect((await dictate({ config, hub: false })).calls[1]).toMatchObject({ url: "https://api.openai.com/v1/chat/completions", auth: "Bearer sk-vault" });
    });
  });

  test("Gemini Transcribe 1 sends native audioTranscriptionConfig (SMART/VERBATIM + customVocabulary)", async () => {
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
    } finally {
      core.close();
    }
  });
});

describe("Dictation speedups: Gemini thinking, prewarm, chunked transcribe + finalize", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const geminiText = (text: string) => json({ candidates: [{ content: { parts: [{ text }] } }] });

  test("geminiThinkingConfig: 2.5 flash budget 0, 2.5 pro 128, 3.x minimal, none for transcribe / 2.0 / 1.5", () => {
    expect(geminiThinkingConfig("gemini-2.5-flash")).toEqual({ thinkingBudget: 0 });
    expect(geminiThinkingConfig("gemini-2.5-flash-lite")).toEqual({ thinkingBudget: 0 });
    expect(geminiThinkingConfig("gemini-2.5-pro")).toEqual({ thinkingBudget: 128 });
    expect(geminiThinkingConfig("gemini-3.5-flash")).toEqual({ thinkingLevel: "minimal" });
    expect(geminiThinkingConfig("gemini-3-pro")).toEqual({ thinkingLevel: "minimal" });
    expect(geminiThinkingConfig("gemini-transcribe-1")).toBeUndefined();
    expect(geminiThinkingConfig("gemini-2.0-flash")).toBeUndefined();
    expect(geminiThinkingConfig("gemini-1.5-pro")).toBeUndefined();
  });

  test("transcribeWithGemini sends thinkingConfig on general models, never on gemini-transcribe-1 or gemini-2.0-flash", async () => {
    const cases: Array<[string, unknown]> = [
      ["gemini-2.5-flash", { thinkingBudget: 0 }],
      ["gemini-2.5-pro", { thinkingBudget: 128 }],
      ["gemini-3.5-flash", { thinkingLevel: "minimal" }],
      ["gemini-transcribe-1", undefined],
      ["gemini-2.0-flash", undefined],
    ];
    for (const [model, expected] of cases) {
      const core = new HelmCore({ path: ":memory:" });
      try {
        const bodies: Array<{ generationConfig?: { thinkingConfig?: unknown } }> = [];
        const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
          bodies.push(JSON.parse(String(init?.body)));
          return geminiText("hello world");
        }) as typeof fetch;
        const svc = new DictationService({ core, secrets: new SecretStore(undefined, {}), env: { GEMINI_API_KEY: "gem" }, fetch: mockFetch });
        svc.setConfig({ provider: "gemini", model });
        const res = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 1000 });
        expect(res.text).toBe("hello world");
        expect(bodies).toHaveLength(1);
        expect(bodies[0]!.generationConfig?.thinkingConfig).toEqual(expected as never);
      } finally {
        core.close();
      }
    }
  });

  test("polishText on Gemini sends thinkingConfig; a 400 with thinkingConfig retries once without it", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      const calls: Array<{ url: string; body: { generationConfig?: { thinkingConfig?: unknown } } }> = [];
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/audio/transcriptions")) return json({ text: "raw words here" });
        const body = JSON.parse(String(init?.body));
        calls.push({ url, body });
        if (body.generationConfig?.thinkingConfig) return new Response("Unknown name thinkingConfig", { status: 400 });
        return geminiText("Raw words here.");
      }) as typeof fetch;
      const svc = new DictationService({
        core, secrets: new SecretStore(undefined, {}), env: { GROQ_API_KEY: "gsk", GEMINI_API_KEY: "gem" }, fetch: mockFetch,
      });
      svc.setConfig({ provider: "groq", polishProvider: "gemini", polishModel: "gemini-2.5-flash" });
      const res = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 1000 });
      expect(res.polished).toBe(true);
      expect(res.text).toBe("Raw words here.");
      expect(calls).toHaveLength(2);
      expect(calls[0]!.url).toContain("/models/gemini-2.5-flash:generateContent");
      expect(calls[0]!.body.generationConfig?.thinkingConfig).toEqual({ thinkingBudget: 0 });
      expect(calls[1]!.body.generationConfig?.thinkingConfig).toBeUndefined();
      expect(calls[1]!.body.generationConfig).toMatchObject({ temperature: 0.1 });

      // Gemini 3 polish model: minimal thinking level, single call when accepted.
      calls.length = 0;
      const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/audio/transcriptions")) return json({ text: "raw words" });
        calls.push({ url, body: JSON.parse(String(init?.body)) });
        return geminiText("Raw words.");
      }) as typeof fetch;
      const svc2 = new DictationService({
        core, secrets: new SecretStore(undefined, {}), env: { GROQ_API_KEY: "gsk", GEMINI_API_KEY: "gem" }, fetch: okFetch,
      });
      svc2.setConfig({ polishModel: "gemini-3.5-flash" });
      await svc2.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 1000 });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.body.generationConfig?.thinkingConfig).toEqual({ thinkingLevel: "minimal" });
    } finally {
      core.close();
    }
  });

  test("transcribeWithGemini retries without thinkingConfig on HTTP 400 (custom model ids never break)", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      const bodies: Array<{ generationConfig?: { thinkingConfig?: unknown } }> = [];
      const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        bodies.push(body);
        return body.generationConfig?.thinkingConfig ? new Response("bad", { status: 400 }) : geminiText("ok then");
      }) as typeof fetch;
      const svc = new DictationService({ core, secrets: new SecretStore(undefined, {}), env: { GEMINI_API_KEY: "gem" }, fetch: mockFetch });
      svc.setConfig({ provider: "gemini", model: "gemini-3-custom-preview" });
      const res = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 1000 });
      expect(res.text).toBe("ok then");
      expect(bodies).toHaveLength(2);
      expect(bodies[1]!.generationConfig?.thinkingConfig).toBeUndefined();

      // A 400 without thinkingConfig (dedicated transcribe model) is not retried.
      bodies.length = 0;
      const failFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response("bad audio", { status: 400 });
      }) as typeof fetch;
      const svc2 = new DictationService({ core, secrets: new SecretStore(undefined, {}), env: { GEMINI_API_KEY: "gem" }, fetch: failFetch });
      svc2.setConfig({ provider: "gemini", model: "gemini-transcribe-1" });
      await expect(svc2.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/webm", durationMs: 1000 })).rejects.toThrow("(400)");
      expect(bodies).toHaveLength(1);
    } finally {
      core.close();
    }
  });

  test("skipHistory transcribes a chunk without spooling audio or recording history", async () => {
    const core = new HelmCore({ path: ":memory:" });
    const dataDir = mkdtempSync(join(tmpdir(), "helm-dict-chunk-"));
    try {
      const mockFetch = (async () => json({ text: "chunk words" })) as unknown as typeof fetch;
      const svc = new DictationService({ core, secrets: new SecretStore(undefined, {}), env: { GROQ_API_KEY: "gsk" }, dataDir, fetch: mockFetch });
      svc.setConfig({ polish: false });
      const res = await svc.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/wav", durationMs: 3000, skipHistory: true });
      expect(res.text).toBe("chunk words");
      expect(res.provider).toBe("groq");
      expect(res.entry.audioPath).toBeUndefined();
      expect(svc.getHistory()).toEqual([]);
      expect(existsSync(join(dataDir, "dictation"))).toBe(false);

      // Failed chunks are not recorded either.
      const failing = new DictationService({
        core, secrets: new SecretStore(undefined, {}), env: { GROQ_API_KEY: "gsk" }, dataDir, retryDelayMs: 1,
        fetch: (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch,
      });
      await expect(failing.transcribe({ audioBase64: SAMPLE_AUDIO, mimeType: "audio/wav", durationMs: 3000, skipHistory: true })).rejects.toThrow();
      expect(svc.getHistory()).toEqual([]);
    } finally {
      core.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("finalize with alreadyPolished applies snippets and records history without any polish LLM call", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      let fetches = 0;
      const mockFetch = (async () => { fetches++; return geminiText("should not be used"); }) as unknown as typeof fetch;
      const svc = new DictationService({ core, secrets: new SecretStore(undefined, {}), env: { GEMINI_API_KEY: "gem" }, fetch: mockFetch });
      svc.setConfig({ provider: "gemini", snippets: [{ trigger: "my cal link", replacement: "https://cal.com/x" }] });
      const res = await svc.finalizeStreamedTranscript({
        entryId: "dct_chunked", rawText: "First part. Send my cal link please.", provider: "gemini", durationMs: 9000,
        appName: "Slack", audioPath: "/tmp/dct_chunked.webm", mimeType: "audio/webm;codecs=opus", alreadyPolished: true,
      });
      expect(fetches).toBe(0);
      expect(res.polished).toBe(true);
      expect(res.text).toBe("First part. Send https://cal.com/x please.");
      const history = svc.getHistory();
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ id: "dct_chunked", polished: true, provider: "gemini", appName: "Slack", mimeType: "audio/webm", durationMs: 9000 });

      // Without alreadyPolished the joined text gets one polish pass.
      const polishedFetch = (async () => { fetches++; return geminiText("Polished once."); }) as unknown as typeof fetch;
      const svc2 = new DictationService({ core, secrets: new SecretStore(undefined, {}), env: { GEMINI_API_KEY: "gem" }, fetch: polishedFetch });
      const res2 = await svc2.finalizeStreamedTranscript({ rawText: "polished once", provider: "gemini", durationMs: 100 });
      expect(fetches).toBe(1);
      expect(res2).toMatchObject({ text: "Polished once.", polished: true });
    } finally {
      core.close();
    }
  });

  test("prewarm HEADs the active provider base, throttles within 30s, skips local engines and never throws", async () => {
    const core = new HelmCore({ path: ":memory:" });
    try {
      const calls: Array<{ url: string; method?: string; signal?: unknown }> = [];
      let fail = false;
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), method: init?.method, signal: init?.signal });
        if (fail) throw new Error("fetch failed: ENOTFOUND");
        return new Response(null, { status: 404 });
      }) as typeof fetch;
      const svc = new DictationService({ core, secrets: new SecretStore(undefined, {}), env: { GEMINI_API_KEY: "gem" }, fetch: mockFetch });
      await svc.prewarm();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ url: "https://generativelanguage.googleapis.com", method: "HEAD" });
      expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
      await svc.prewarm();
      expect(calls).toHaveLength(1);

      // A different service (fresh throttle) whose network fails: resolves quietly.
      fail = true;
      const svc2 = new DictationService({ core, secrets: new SecretStore(undefined, {}), env: { GROQ_API_KEY: "gsk" }, fetch: mockFetch });
      await expect(svc2.prewarm()).resolves.toBeUndefined();
      expect(calls.at(-1)).toMatchObject({ url: "https://api.groq.com/openai/v1", method: "HEAD" });

      // Nothing configured / local engines: no request.
      const before = calls.length;
      const none = new DictationService({ core, secrets: new SecretStore(undefined, {}), env: {}, fetch: mockFetch });
      none.setConfig({ provider: "local-http", baseUrl: "http://127.0.0.1:8080/v1" });
      await none.prewarm();
      expect(calls.length).toBe(before);
    } finally {
      core.close();
    }
  });
});

describe("dictation history replication", () => {
  const service = (core: HelmCore) => new DictationService({ core, secrets: new SecretStore(undefined, {}), env: {} });
  const say = (svc: DictationService, text: string, entryId?: string) =>
    svc.finalizeStreamedTranscript({ entryId, rawText: text, provider: "groq", durationMs: 1000, alreadyPolished: true });
  const ticking = () => {
    let now = Date.parse("2026-12-07T12:00:00.000Z");
    return () => new Date((now += 1000));
  };
  const texts = (svc: DictationService) => svc.getHistory().map((e) => e.text);
  const sync = (a: HelmCore, b: HelmCore) => {
    for (let i = 0; i < 2; i++) for (const r of [a.pullFrom(b), b.pullFrom(a)]) expect(r.rejected).toEqual([]);
  };

  test("each dictation replicates one entry, and the oldest is evicted past 50", async () => {
    const core = new HelmCore({ clock: ticking() });
    const svc = service(core);
    for (let i = 0; i < 53; i++) await say(svc, `${i} ${"word ".repeat(200)}`);
    const history = svc.getHistory();
    expect(history).toHaveLength(50);
    expect(history[0]!.text.startsWith("52 ")).toBe(true);
    expect(history.at(-1)!.text.startsWith("3 ")).toBe(true);
    const last = core.exportOpsSince({}, 100_000).at(-1)!;
    expect(JSON.stringify(last.payload).length).toBeLessThan(4_000);
    expect(Object.keys(core.settings.list("workspace.dictation.history."))).toHaveLength(50);
    core.close();
  });

  test("a retry replaces its entry instead of adding one", async () => {
    const core = new HelmCore({ clock: ticking() });
    const svc = service(core);
    await say(svc, "first", "dct_a");
    await say(svc, "other", "dct_b");
    await say(svc, "first again", "dct_a");
    expect(texts(svc)).toEqual(["first again", "other"]);
    core.close();
  });

  test("two pods dictating at once keep both entries, and clearing on one clears both", async () => {
    const clock = ticking();
    const a = new HelmCore({ clock });
    const b = new HelmCore({ clock, seedDefaults: false });
    const [sa, sb] = [service(a), service(b)];
    // History written by an older version stays visible and is cleared too.
    a.settings.set("workspace.dictation.history", [
      { id: "old", rawText: "old", text: "old", provider: "groq", polished: false, durationMs: 1, createdAt: "2026-12-01T00:00:00.000Z" },
    ]);
    sync(a, b);
    await say(sa, "from a");
    await say(sb, "from b");
    sync(a, b);
    expect(texts(sa)).toEqual(["from b", "from a", "old"]);
    expect(texts(sb)).toEqual(texts(sa));
    sb.clearHistory();
    sync(a, b);
    expect(texts(sa)).toEqual([]);
    expect(texts(sb)).toEqual([]);
    await say(sa, "after clear");
    sync(a, b);
    expect(texts(sb)).toEqual(["after clear"]);
    a.close();
    b.close();
  });
});
