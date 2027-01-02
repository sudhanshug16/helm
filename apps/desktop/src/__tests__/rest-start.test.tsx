import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  classifyAiFailure, defaultQuietTimeZone, helmAgentTemplate, newId, nowIso, QuietTimeConfig,
  type AgentId, type AgentRole, type AgentRun, type DaemonSystemOutput, type Task, type Thread,
} from "@helm/protocol";
import { PendingAttachments } from "../components/Attachments";
import { useAiReadinessStore } from "../components/ConnectAiCard";
import { ConnectPodScreen } from "../components/ConnectPodScreen";
import { loadSection, OFFLINE_BANNER_DELAY_MS, PopoutShell } from "../components/PopoutShell";
import { SlackWorkspacePanel } from "../components/SlackWorkspacePanel";
import { Toast } from "../components/ui";
import { FailedRunBanner } from "../components/chat/Transcript";
import { resetHostShellForTests } from "../lib/browser-tab-flag";
import { clearAllDrafts } from "../lib/drafts";
import { parsePopoutKey } from "../lib/popout";
import { postMessage } from "../lib/post-message";
import { buildQuickSearchItems, filterQuickSearchItems } from "../lib/quick-search";
import { useWaiting } from "../lib/when-live";
import { chatNotice, formatToastNotice, useHelmStore, type HelmState } from "../store/useHelmStore";
import { DictationSettings } from "../views/DictationSettings";
import { PermissionsSettings } from "../views/PermissionsSettings";
import { QuietTimeSettings } from "../views/QuietTimeSettings";
import { click, field, installDom, press, type, type TestDom } from "./helpers/dom";

const initial: HelmState = { ...useHelmStore.getInitialState() };
const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };

const emptyReadiness: DaemonSystemOutput<"ai.readiness"> = {
  ready: false,
  currentModelReady: false,
  harnesses: [
    { preset: "claude-acp", label: "Claude Code", installed: true, signedIn: false, viaHub: false, refused: false, signInCommand: "claude login", installUrl: "https://docs.anthropic.com" },
    { preset: "codex-acp", label: "Codex", installed: false, signedIn: false, viaHub: false, refused: false, signInCommand: "codex login", installUrl: "https://github.com/openai/codex" },
    { preset: "antigravity-acp", label: "Antigravity", installed: false, signedIn: false, viaHub: false, refused: false, signInCommand: "agy auth login", installUrl: "https://antigravity.google" },
  ],
  apiProviders: [
    { provider: "anthropic", label: "Anthropic", configured: false, viaHub: false, secretName: "anthropic_api_key", defaultModel: "claude-opus-5-5" },
    { provider: "openai", label: "OpenAI", configured: false, viaHub: false, secretName: "openai_api_key", defaultModel: "gpt-5.4" },
    { provider: "gemini", label: "Gemini", configured: false, viaHub: false, secretName: "gemini_api_key", defaultModel: "gemini-3.1-pro-preview" },
    { provider: "openrouter", label: "OpenRouter", configured: false, viaHub: false, secretName: "openrouter_api_key", defaultModel: "anthropic/claude-opus-5.5" },
  ],
  company: { connected: false, mode: "own_first", providesAi: false },
};

const readyWithOpenAi: DaemonSystemOutput<"ai.readiness"> = {
  ...emptyReadiness,
  ready: true,
  currentModelReady: false,
  apiProviders: emptyReadiness.apiProviders.map((p) => p.provider === "openai" ? { ...p, configured: true } : p),
};

describe("xd/rest-start repairs", () => {
  let dom: TestDom;
  let observer: PropertyDescriptor | undefined;

  beforeAll(async () => {
    dom = await installDom();
    observer = Object.getOwnPropertyDescriptor(globalThis, "MutationObserver");
    Object.defineProperty(globalThis, "MutationObserver", { configurable: true, value: (window as any).MutationObserver });
    await loadSection(parsePopoutKey("section:agents")!);
    await loadSection(parsePopoutKey("section:settings")!);
  });

  beforeEach(() => {
    resetHostShellForTests();
    useAiReadinessStore.getState().reset();
    clearAllDrafts();
    useHelmStore.setState({ ...initial, start: async () => {}, stop: () => {} }, true);
  });

  afterEach(async () => {
    await act(async () => useWaiting.getState().takeBack?.());
    await dom.cleanup();
    resetHostShellForTests();
    useAiReadinessStore.getState().reset();
    clearAllDrafts();
  });

  afterAll(async () => {
    if (observer) Object.defineProperty(globalThis, "MutationObserver", observer);
    else delete (globalThis as any).MutationObserver;
    await dom.restore();
  });

  test("1: first screen with no AI shows Connect an AI card and sends the typed message after connecting a key", async () => {
    let readiness = emptyReadiness;
    const savedSecrets: Record<string, string> = {};
    const sentMessages: string[] = [];
    (window as any).happyDOM.setURL("http://localhost/app/?popout=section:agents&bare=1#new");

    const call = async (method: string, params: any) => {
      if (method === "agents.upsert") return { role: { ...role, modelConfig: params.role.modelConfig } };
      if (method === "threads.create") return { thread: { id: params.id ?? newId("thread"), roleId: role.id, title: params.title, kind: "side_chat", status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso() } };
      if (method === "threads.send") {
        sentMessages.push(params.content);
        return { message: { id: params.messageId, threadId: params.threadId, authorType: "owner", authorId: "owner", authorName: "Owner", content: params.content, attachments: [], toolCalls: [], createdAt: nowIso() } };
      }
      return { items: [] };
    };
    const callSystem = async (method: string, params: any) => {
      if (method === "ai.readiness") return readiness;
      if (method === "secrets.set") {
        savedSecrets[params.name] = params.value;
        readiness = {
          ...emptyReadiness,
          ready: true,
          currentModelReady: true,
          apiProviders: emptyReadiness.apiProviders.map((p) => p.secretName === params.name ? { ...p, configured: true } : p),
        };
        return { ref: `secret:${params.name}` };
      }
      return { items: [] };
    };

    useHelmStore.setState({
      mode: "live",
      session: 1,
      section: "agents",
      chatDraft: true,
      roles: [role],
      call: call as any,
      callSystem: callSystem as any,
      start: async () => {},
      stop: () => {},
    });

    const { container } = await dom.mount(<PopoutShell target={parsePopoutKey("section:agents")!} />);
    await act(async () => { await Bun.sleep(20); });

    const card = container.querySelector('[data-connect-ai-card="setup"]');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain("Connect an AI");
    expect(card!.textContent).toContain("Claude Code");
    expect(card!.textContent).toContain("Codex");
    expect(card!.textContent).toContain("Antigravity");
    expect(card!.textContent).toContain("Company AI");
    expect(container.textContent).toContain("No AI connected");

    // Type and submit while no AI is ready: message is kept, never sent to a doomed turn.
    const box = field(container, "Message Helm…") as HTMLTextAreaElement;
    await type(box, "Plan my Monday");
    await press(box, "Enter");
    expect(sentMessages).toEqual([]);
    expect(container.querySelector("[data-pending-setup-message]")?.textContent).toContain("Plan my Monday");

    // Save an API key inside the Connect an AI card -> message sends automatically!
    const keyInput = container.querySelector<HTMLInputElement>("[data-connect-ai-key-input]")!;
    await type(keyInput, "sk-ant-live-key");
    await click(container.querySelector<HTMLButtonElement>("[data-connect-ai-save-key]")!);
    await act(async () => { await Bun.sleep(30); });

    expect(savedSecrets.anthropic_api_key).toBe("sk-ant-live-key");
    expect(sentMessages).toEqual(["Plan my Monday"]);
  });

  test("2: failed turn for sign-in, key, limit, or model uses the same ConnectAiCard with Sign in again / Use another AI / Try again", async () => {
    expect(classifyAiFailure("401 Unauthorized: OAuth session expired")?.kind).toBe("sign_in");
    expect(classifyAiFailure("anthropic: missing credential env:ANTHROPIC_API_KEY")?.kind).toBe("missing_key");
    expect(classifyAiFailure("HTTP 429 rate limit exceeded")?.kind).toBe("limit");
    expect(classifyAiFailure("model claude-xyz not found")?.kind).toBe("model_unavailable");

    const retried: string[] = [];
    const switched: string[] = [];
    useHelmStore.setState({
      mode: "live",
      session: 2,
      roles: [role],
      retryThread: async (id) => { retried.push(id); },
      call: (async (method: string, params: any) => {
        if (method === "agents.upsert") {
          switched.push(params.role.modelConfig.provider);
          return { role: { ...role, modelConfig: params.role.modelConfig } };
        }
        return {};
      }) as any,
      callSystem: (async (method: string) => method === "ai.readiness" ? readyWithOpenAi : {}) as any,
    });

    const failedRun: AgentRun = {
      id: newId("run"),
      agentId: role.id,
      threadId: newId("thread"),
      podId: newId("pod"),
      status: "failed",
      model: "claude-opus-5-5",
      error: "401 Unauthorized: OAuth session expired. Please sign in to Anthropic again.",
      epoch: 1,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      estimatedCostUsd: 0,
      startedAt: nowIso(),
      finishedAt: nowIso(),
    };

    const { container } = await dom.mount(<FailedRunBanner run={failedRun} />);
    await act(async () => { await Bun.sleep(20); });

    const card = container.querySelector('[data-connect-ai-card="failed_turn"]');
    expect(card).not.toBeNull();
    expect(card!.className).toContain("border-l-bad");
    expect(card!.textContent).toContain("Sign in to Anthropic again");
    expect(card!.textContent).toContain("Sign in again");
    expect(card!.textContent).toContain("Use another AI for this message");
    expect(card!.textContent).toContain("Try again");
    // Raw 401 hidden behind Details by default, and full AI setup stays folded until requested.
    expect(card!.textContent).not.toContain("401 Unauthorized");
    expect(card!.textContent).not.toContain("Or paste an API key");
    expect(card!.textContent).not.toContain("Claude Code");

    // Pick another AI for this message -> switches to OpenAI and retries
    const switchBtn = [...card!.querySelectorAll("button")].find((b) => b.textContent?.includes("Use another AI for this message"))!;
    await click(switchBtn);
    const openAiBtn = [...card!.querySelectorAll("button")].find((b) => b.textContent?.includes("OpenAI"))!;
    await click(openAiBtn);
    await act(async () => { await Bun.sleep(20); });
    expect(switched).toEqual(["openai"]);
    expect(retried).toEqual([failedRun.threadId]);
  });

  test("3: normal browser gets slim nav + Cmd/Ctrl+K search; Ardia gets no second nav; Board #task= opens on mounted tab", async () => {
    const task: Task = {
      id: newId("task"), key: "T-42", title: "Ship quarterly billing", description: "", status: "backlog", priority: "normal",
      domain: "ops", assigneeRoleIds: [], createdBy: "owner", labels: [], createdAt: nowIso(), updatedAt: nowIso(),
    };
    const thread: Thread = {
      id: newId("thread"), roleId: role.id, title: "Launch checklist", kind: "side_chat", status: "active",
      autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
    };

    // Pure search list check
    const items = buildQuickSearchItems({ threads: [thread], tasks: [task], projects: [], triggers: [], matters: [] });
    expect(filterQuickSearchItems(items, "billing").some((i) => i.key === `task:${task.id}`)).toBe(true);
    expect(filterQuickSearchItems(items, "checklist").some((i) => i.key === `chat:${thread.id}`)).toBe(true);
    expect(filterQuickSearchItems(items, "quiet").some((i) => i.key === "settings:quiet")).toBe(true);

    // Normal browser mode (no Ardia plugin answering)
    (window as any).happyDOM.setURL("http://localhost/app/?popout=section:board&bare=1");
    useHelmStore.setState({
      mode: "live", session: 3, section: "board", popoutTarget: parsePopoutKey("section:board"),
      tasks: [task], threads: [thread], roles: [role],
      call: (async () => ({ items: [] })) as any,
      callSystem: (async () => ({ items: [], clips: [] })) as any,
      start: async () => {}, stop: () => {},
    });

    const { container, unmount } = await dom.mount(<PopoutShell target={parsePopoutKey("section:board")!} />);
    await act(async () => { await Bun.sleep(160); });

    const nav = container.querySelector("[data-browser-nav]");
    expect(nav).not.toBeNull();
    expect(nav!.textContent).toContain("Chat");
    expect(nav!.textContent).toContain("Work");
    expect(nav!.textContent).toContain("Apps");
    expect(nav!.textContent).toContain("Memory");
    expect(nav!.textContent).toContain("Settings");

    // Cmd/Ctrl+K opens Quick Search and gives each Helm place its own icon (not the Settings gear for every place)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
      await Bun.sleep(20);
    });
    const quickSearch = document.querySelector("[data-quick-search]");
    expect(quickSearch).not.toBeNull();
    expect(quickSearch!.textContent).toContain("Ship quarterly billing");
    const chatSvg = quickSearch!.querySelector('[data-quick-search-item="place:new-chat"] svg')?.innerHTML;
    const workSvg = quickSearch!.querySelector('[data-quick-search-item="place:board"] svg')?.innerHTML;
    const appsSvg = quickSearch!.querySelector('[data-quick-search-item="place:apps"] svg')?.innerHTML;
    const settingsSvg = quickSearch!.querySelector('[data-quick-search-item="place:settings"] svg')?.innerHTML;
    expect(chatSvg).toBeTruthy();
    expect(workSvg).toBeTruthy();
    expect(appsSvg).toBeTruthy();
    expect(settingsSvg).toBeTruthy();
    expect(new Set([chatSvg, workSvg, appsSvg, settingsSvg]).size).toBe(4);

    // Board #task=<id> hash navigation works on already-mounted tab
    await act(async () => {
      window.history.replaceState(null, "", `#task=${task.id}`);
      window.dispatchEvent(new Event("hashchange"));
      await Bun.sleep(20);
    });
    expect(useHelmStore.getState().taskId).toBe(task.id);
    await unmount();

    // Inside Ardia (ardiaPluginBridge present): NO second navigation bar!
    resetHostShellForTests();
    (window as any).ardiaPluginBridge = {};
    try {
      const mountedArdia = await dom.mount(<PopoutShell target={parsePopoutKey("section:board")!} />);
      await act(async () => { await Bun.sleep(160); });
      expect(mountedArdia.container.querySelector("[data-browser-nav]")).toBeNull();
      await mountedArdia.unmount();
    } finally {
      delete (window as any).ardiaPluginBridge;
    }
  });

  test("4 & 24: Toast caps height/width top-right, puts Zod/JSON dumps behind Details, and suppresses duplicate open-chat failure toast", async () => {
    const rawZod = JSON.stringify([
      { code: "invalid_type", expected: "string", path: ["items", 0, "tool"], message: "Invalid input" },
      { code: "invalid_value", expected: "pending|running", path: ["items", 0, "status"], message: "Invalid option" },
    ], null, 2);
    const formatted = formatToastNotice(rawZod);
    expect(formatted.text.length).toBeLessThan(120);
    expect(formatted.text).not.toContain("invalid_type");
    expect(formatted.details).toContain("invalid_type");

    const { container } = await dom.mount(<Toast text={formatted.text} details={formatted.details} onDismiss={() => {}} />);
    const toast = container.querySelector("[data-toast]")!;
    expect(toast.className).toContain("top-4");
    expect(toast.className).toContain("right-4");
    expect(toast.className).toContain("max-w-[min(420px");
    expect(toast.querySelector("[data-toast-details]")).toBeNull();
    await click(toast.querySelector<HTMLButtonElement>("[data-toast-details-toggle]")!);
    expect(toast.querySelector("[data-toast-details]")?.textContent).toContain("invalid_type");

    // Duplicate toast suppressed when thread is open on screen
    const threadId = newId("thread");
    const openState: HelmState = { ...useHelmStore.getInitialState(), section: "agents", threadId, chatDraft: false, chatHistoryOpen: false };
    const failed: AgentRun = {
      id: newId("run"), agentId: role.id, threadId, podId: newId("pod"), status: "failed", model: "m", error: "boom",
      epoch: 1, inputTokens: 0, outputTokens: 0, cachedTokens: 0, estimatedCostUsd: 0, startedAt: nowIso(), finishedAt: nowIso(),
    };
    expect(chatNotice(openState, failed)).toBeUndefined();
  });

  test("5: offline banner appears after 3s with Try now, sending queues until reconnected, and ConnectPodScreen puts commands under Details", async () => {
    expect(OFFLINE_BANNER_DELAY_MS).toBe(3_000);
    // ConnectPodScreen plain language & collapsed Details
    useHelmStore.setState({ mode: "offline", origin: "http://127.0.0.1:4242", probing: false });
    const connect = await dom.mount(<ConnectPodScreen />);
    expect(connect.container.textContent).toContain("Helm isn’t running on this computer");
    expect(connect.container.textContent).toContain("Open the Helm app");
    expect(connect.container.textContent).not.toContain("bun run dev:daemon");
    expect(connect.container.querySelector("[data-connect-details]")).toBeNull();
    await click(connect.container.querySelector<HTMLButtonElement>("[data-connect-details-toggle]")!);
    expect(connect.container.querySelector("[data-connect-details]")?.textContent).toContain("bun run dev:daemon");
    await connect.unmount();

    // Queued sending while streamDisconnected waits and sends once reconnected
    const sent: string[] = [];
    useHelmStore.setState({ mode: "live", streamOnline: false, streamDisconnected: true });
    const pending = postMessage(
      (async (method: string, params: any) => {
        if (method === "threads.send") {
          sent.push(params.content);
          return { message: { id: params.messageId, threadId: params.threadId, authorType: "owner", authorId: "owner", authorName: "Owner", content: params.content, attachments: [], toolCalls: [], createdAt: nowIso() } };
        }
        return {};
      }) as any,
      { threadId: newId("thread"), content: "Send after reconnect", wake: true, messageId: newId("message") },
    );
    await Bun.sleep(15);
    expect(sent).toEqual([]);
    useHelmStore.setState({ streamOnline: true, streamDisconnected: false });
    const msg = await pending;
    expect(msg.content).toBe("Send after reconnect");
    expect(sent).toEqual(["Send after reconnect"]);
  });

  test("8: failed attachment chip wraps error cleanly instead of truncating mid-word", () => {
    const html = renderToStaticMarkup(
      <PendingAttachments
        items={[{
          id: "att_1",
          file: new File(["pdf"], "q1-report.pdf", { type: "application/pdf" }),
          name: "q1-report.pdf",
          sizeBytes: 2048,
          image: false,
          status: "error",
          error: "This computer's disk is full. Free up some space and try again.",
        }]}
        onRemove={() => {}}
        onRetry={() => {}}
      />,
    );
    expect(html).toContain("This computer&#x27;s disk is full. Free up some space and try again.");
    expect(html).toContain("line-clamp-2");
    expect(html).toContain("max-w-[360px]");
  });

  test("11, 12, 20: Dictation setup callout + Advanced audio, Quiet Time local timezone + plain checkboxes, Permissions & Slack guidance", async () => {
    // 11: Dictation
    const dictHtml = renderToStaticMarkup(<DictationSettings />);
    expect(dictHtml).toContain("Advanced audio");
    expect(dictHtml).toContain("Disable automatic microphone gain");
    expect(dictHtml).not.toContain("Skip browser AGC for cleaner Hinglish");

    // 12: Quiet Time
    useHelmStore.setState({ quiet: QuietTimeConfig.parse({}) });
    const quietHtml = renderToStaticMarkup(<QuietTimeSettings />);
    expect(quietHtml).toContain(`${defaultQuietTimeZone()} (this computer)`);
    expect(quietHtml).toContain("Routine task updates");
    expect(quietHtml).toContain("Background health checks");
    expect(quietHtml).not.toContain("breadcrumb.added, heartbeat");

    // 20: Permissions & Slack
    const permHtml = renderToStaticMarkup(<PermissionsSettings />);
    expect(permHtml).toContain("Helm app not connected");
    expect(permHtml).toContain("Check again");
    expect(permHtml).toContain("Chat, Work, Apps, and Memory still work normally");

    (window as any).happyDOM.setURL("http://localhost/app/?popout=section:settings&bare=1");
    useHelmStore.setState({
      mode: "live",
      callSystem: (async (method: string) => method === "slack.session.status" ? { connected: false, workspaces: [] } : {}) as any,
    });
    const slack = await dom.mount(<SlackWorkspacePanel />);
    await act(async () => { await Bun.sleep(160); });
    expect(slack.container.textContent).toContain("Helm's browser (Ardia)");
    expect(slack.container.querySelector("[data-slack-ardia-note]")).not.toBeNull();
    expect(slack.container.querySelector("[data-helm-slack-connect]")).toBeNull();
    await slack.unmount();
  });
});
