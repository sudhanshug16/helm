import type { HelmCore } from "@helm/core";
import { SLACK_MENTIONS_TRIGGER_ID, SLACK_TRIGGER_ID, type ConnectorConfig, type ConnectorStatus } from "@helm/protocol";
import type { SecretStore } from "../../secrets";
import { toSlackMrkdwn } from "../../slack/compact";
import type { TriggerEvents } from "../../triggers/events";
import { errorMessage, type Logger } from "../../util/log";
import { configString, connectorSecret, publishConnectorStatus, seedConnector } from "./config";

export interface SlackConnectorOptions {
  core: HelmCore;
  secrets: SecretStore;
  /** Whether this pod holds the socket. */
  leads: () => boolean;
  socketMode?: boolean;
  events: TriggerEvents;
  logger: Logger;
  fetch?: typeof fetch;
  /** Local credential fallbacks. */
  botToken?: string;
  appToken?: string;
  ownerUserId?: string;
  botUserId?: string;
  apiBaseUrl?: string;
  /** Injectable WebSocket constructor (tests). */
  WebSocketImpl?: typeof WebSocket;
}

interface SlackMessage {
  channel: string;
  /** Names the message, together with the channel. */
  ts: string;
  threadTs: string;
  user: string;
  actorName: string;
  isOwner: boolean;
  text: string;
  /** It names Helm. */
  mention: boolean;
}

type Raw = Record<string, unknown>;
interface SocketConfig {
  connector: ConnectorConfig;
  appToken: string;
}

/** These two only pass what people write in Slack on to Helm's main chat. */
const TO_HELM = [SLACK_TRIGGER_ID, SLACK_MENTIONS_TRIGGER_ID];

const IGNORED_SUBTYPES = new Set([
  "bot_message",
  "message_changed",
  "message_deleted",
  "channel_join",
  "channel_leave",
  "channel_topic",
  "channel_purpose",
  "group_join",
]);

const POSTED_SETTING_PREFIX = "slack.posted.";
const MAX_POSTED_MEMORY = 200;
const SCHEDULED_MATCH_WINDOW_S = 120;

interface PendingSlackSend {
  channel: string;
  text: string;
  postAt?: number;
}

/**
 * Slack: takes in the messages of the workspace, through Socket Mode (an outbound WebSocket, held by one pod) or the
 * owner's Hub, and posts for Helm.
 */
export class SlackConnector {
  private readonly fetchImpl: typeof fetch;
  private socket?: WebSocket;
  private socketConfig?: SocketConfig;
  private socketModeStarted = false;
  private retries = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private status: ConnectorStatus = "disconnected";
  private readonly posted = new Set<string>();
  private readonly sending = new Set<PendingSlackSend>();
  private readonly scheduled: PendingSlackSend[] = [];

  constructor(private readonly opts: SlackConnectorOptions) {
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
    seedConnector(opts.core, "slack", { botToken: "env:SLACK_BOT_TOKEN", appToken: "env:SLACK_APP_TOKEN" });
  }

  get connector(): ConnectorConfig | undefined {
    return this.opts.core.events.getConnectorByKind("slack", "Slack");
  }

  private secret(connector: ConnectorConfig | undefined, key: "appToken" | "botToken"): string | undefined {
    if (connector?.enabled) return connectorSecret(connector, key, this.opts.secrets, this.opts[key]);
  }

  private socketToken(connector: ConnectorConfig | undefined): string | undefined {
    const enabled = connector?.config.socketMode ?? this.opts.socketMode;
    return enabled === false ? undefined : this.secret(connector, "appToken");
  }

  /** The owner's Slack user id, when configured. */
  get ownerUserId(): string | undefined {
    const connector = this.connector;
    return (connector && configString(connector, "ownerUserId")) ?? this.opts.ownerUserId;
  }

  get configured(): { socketMode: boolean; canPost: boolean } {
    const connector = this.connector;
    return {
      socketMode: !!this.socketToken(connector),
      canPost: !!this.secret(connector, "botToken"),
    };
  }

  /** The enabled connector's bot token (fallback credentials for Helm's native Slack tools). Daemon-internal only. */
  botToken(): string | undefined {
    return this.secret(this.connector, "botToken");
  }

  get connectionStatus(): string {
    return this.status;
  }

  /** Remember an outbound send while its HTTP request is in flight (catches Socket Mode events arriving before the response). */
  noteSending(channel: string, text: string): () => void {
    const entry: PendingSlackSend = { channel, text: text.trim() };
    this.sending.add(entry);
    return () => this.sending.delete(entry);
  }

  /**
   * Remember a message Helm itself posted to Slack (including through the owner's browser session), and replicate the
   * key so another computer polling the Hub or holding the socket does not treat it as written by the owner.
   */
  notePosted(msg: { channel: string; ts?: string; text?: string; postAt?: number }): void {
    if (msg.ts) {
      const ref = `${msg.channel}:${msg.ts}`;
      this.posted.add(ref);
      while (this.posted.size > MAX_POSTED_MEMORY) {
        const oldest = this.posted.values().next().value;
        if (oldest === undefined) break;
        this.posted.delete(oldest);
      }
      const key = `${POSTED_SETTING_PREFIX}${this.opts.core.podId}`;
      const existing = this.opts.core.settings.get<string[]>(key, []);
      const next = [...existing.filter((x) => x !== ref), ref].slice(-MAX_POSTED_MEMORY);
      this.opts.core.settings.set(key, next);
    } else if (msg.text && msg.postAt !== undefined) {
      this.scheduled.push({ channel: msg.channel, text: msg.text.trim(), postAt: msg.postAt });
      if (this.scheduled.length > MAX_POSTED_MEMORY) this.scheduled.splice(0, this.scheduled.length - MAX_POSTED_MEMORY);
    }
  }

  private postedByHelm(channel: string, ts: string, rawText: string, normalizedText: string): boolean {
    const ref = `${channel}:${ts}`;
    if (this.posted.has(ref)) return true;
    for (const value of Object.values(this.opts.core.settings.list(POSTED_SETTING_PREFIX))) {
      if (Array.isArray(value) && value.includes(ref)) {
        this.posted.add(ref);
        return true;
      }
    }
    const raw = rawText.trim();
    const matchesText = (t: string) => t === raw || t === normalizedText;
    for (const s of this.sending) {
      if (s.channel === channel && matchesText(s.text)) return true;
    }
    const tsSec = Number(ts);
    const idx = this.scheduled.findIndex((s) =>
      s.channel === channel && matchesText(s.text) && s.postAt !== undefined && Math.abs(tsSec - s.postAt) <= SCHEDULED_MATCH_WINDOW_S,
    );
    if (idx >= 0) {
      this.scheduled.splice(idx, 1);
      return true;
    }
    return false;
  }

  /* ------------------------------ messages --------------------------------- */

  /** Undefined for what Helm wrote itself, for joins, edits and the like, and while Slack is switched off. */
  private parse(payload: Raw): SlackMessage | undefined {
    const connector = this.connector;
    if (!connector?.enabled || payload.type !== "event_callback") return undefined;
    const event = (payload.event ?? {}) as Raw;
    const auths = (payload.authorizations as Raw[] | undefined) ?? [];
    const botUser = configString(connector, "botUserId") ?? this.opts.botUserId ??
      (auths.find((a) => a.is_bot)?.user_id as string | undefined);
    if (event.bot_id || (botUser && event.user === botUser)) return undefined;
    if (typeof event.subtype === "string" && IGNORED_SUBTYPES.has(event.subtype)) return undefined;
    if (event.type !== "message" && event.type !== "app_mention") return undefined;
    const user = String(event.user ?? ""), channel = String(event.channel ?? ""), ts = String(event.ts ?? "");
    if (!user || !channel || !(Number(ts) > 0)) return undefined;
    const raw = String(event.text ?? "");
    const text = (botUser ? raw.replaceAll(`<@${botUser}>`, "@helm") : raw).trim();
    if (this.postedByHelm(channel, ts, raw, text)) return undefined;
    const profile = event.user_profile as Raw | undefined;
    return {
      channel, ts, threadTs: String(event.thread_ts ?? ts), user, text,
      actorName: String(profile?.display_name || profile?.real_name || user),
      isOwner: user === this.ownerUserId,
      mention: event.type === "app_mention" || /(?<!\w)@helm\b/i.test(text),
    };
  }

  /**
   * One `event_callback` payload, from the socket or the Hub: to the chats linked to its Slack thread and to the triggers.
   * Once it returns, what follows from it is stored. Slack sends a message that names Helm twice, as `message` and as
   * `app_mention`; the two are one event. `receivedAt`: when it came to the Hub, if it did.
   */
  handleEnvelope(payload: Raw, receivedAt = this.opts.core.clock().toISOString()): void {
    const message = this.parse(payload);
    if (!message) return;
    const { core, events } = this.opts;
    const { channel, ts, threadTs, text, user, actorName } = message;
    const event = {
      key: `slack:${channel}:${ts}`, topic: message.mention ? "slack.mention" : "slack.message", about: channel,
      at: new Date(Number(ts) * 1000).toISOString(),
      author: { type: message.isOwner ? "owner" as const : "team_member" as const, id: user, name: actorName },
      text: `[slack ${channel}] ${text}\n\n(Slack ${channel}, thread_ts ${threadTs}; reply with slack_post_message)`,
    };
    // Either the linked chats answer it or Helm's main chat, and never both.
    const told = events.tellLinked([["slack_thread", `${channel}:${threadTs}`]], event, receivedAt, TO_HELM);
    if (told.size) for (const id of TO_HELM) { const main = core.getTrigger(id)?.threadId; if (main) told.add(main); }
    events.offer(event, told);
  }

  /* ---------------------------- Socket Mode -------------------------------- */

  async startSocketMode(): Promise<void> {
    this.socketModeStarted = true;
    await this.reload();
  }

  async reload(force = false): Promise<void> {
    const connector = this.connector;
    const appToken = this.socketToken(connector);
    const next = this.socketModeStarted && connector && appToken && this.opts.leads()
      ? { connector, appToken } : undefined;
    const current = this.socketConfig;
    if (!force && next && current?.connector.id === next.connector.id && current.appToken === next.appToken) return;
    if (!next && !current) {
      // While another pod holds the socket, or is the one to, the status is that pod's to say.
      if (connector && (!connector.enabled || (!appToken && this.opts.leads()))) this.setStatus(connector, connector.enabled ? "disconnected" : "disabled");
      return;
    }
    this.closeSocket();
    if (current) this.setStatus(current.connector, connector?.id === current.connector.id && !connector.enabled ? "disabled" : "disconnected");
    if (next) {
      this.socketConfig = next;
      await this.openSocket(next);
    }
  }

  private setStatus(connector: ConnectorConfig, status: ConnectorStatus, message?: string): void {
    this.status = status;
    try {
      publishConnectorStatus(this.opts.core, connector, status, message);
    } catch (e) {
      // With a full disk. The socket goes on, and is opened again when it closes.
      this.opts.logger.warn("slack status could not be stored", { status, error: errorMessage(e) });
    }
  }

  private async openSocket(config: SocketConfig): Promise<void> {
    if (this.socketConfig !== config || !this.opts.leads()) return;
    this.setStatus(config.connector, "connecting");
    try {
      const res = await this.fetchImpl(`${this.apiBase}/apps.connections.open`, {
        method: "POST",
        headers: { authorization: `Bearer ${config.appToken}`, "content-type": "application/x-www-form-urlencoded" },
      });
      const body = (await res.json()) as { ok: boolean; url?: string; error?: string };
      if (this.socketConfig !== config || !this.opts.leads()) return;
      if (!body.ok || !body.url) throw new Error(body.error ?? "apps.connections.open failed");
      const WS = this.opts.WebSocketImpl ?? WebSocket;
      const ws = new WS(body.url);
      this.socket = ws;
      ws.onmessage = (ev) => {
        if (this.socket === ws && this.opts.leads()) {
          this.onSocketMessage(ws, config, typeof ev.data === "string" ? ev.data : String(ev.data));
        }
      };
      ws.onclose = () => {
        if (this.socket !== ws) return;
        this.socket = undefined;
        if (this.status !== "error") this.setStatus(config.connector, "disconnected");
        this.scheduleReconnect(config);
      };
      ws.onerror = () => {
        if (this.socket !== ws) return;
        this.setStatus(config.connector, "error", "Slack socket connection failed");
        ws.close();
      };
    } catch (e) {
      if (this.socketConfig !== config) return;
      this.setStatus(config.connector, "error", "Could not open Slack Socket Mode");
      this.opts.logger.warn("slack socket mode connect failed", { error: errorMessage(e).replaceAll(config.appToken, "[redacted]") });
      this.scheduleReconnect(config);
    }
  }

  private scheduleReconnect(config: SocketConfig): void {
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.retries++, 6));
    this.reconnectTimer = setTimeout(() => void this.openSocket(config), delay);
  }

  private onSocketMessage(ws: WebSocket, config: SocketConfig, data: string): void {
    let msg: Raw;
    try {
      msg = JSON.parse(data) as Raw;
    } catch {
      return;
    }
    if (msg.type === "hello") {
      this.setStatus(config.connector, "connected");
      this.retries = 0;
      return;
    }
    if (msg.type === "disconnect") {
      ws.close();
      return;
    }
    if (msg.type === "events_api" && msg.payload) {
      try {
        this.handleEnvelope(msg.payload as Raw);
      } catch (e) {
        // Not confirmed, so Slack sends it again.
        this.opts.logger.error("slack socket event failed", { error: errorMessage(e) });
        return;
      }
    }
    if (msg.envelope_id) ws.send(JSON.stringify({ envelope_id: msg.envelope_id }));
  }

  stop(): void {
    this.socketModeStarted = false;
    const connector = this.connector;
    this.closeSocket();
    if (connector?.enabled) this.setStatus(connector, "disconnected");
  }

  private closeSocket(): void {
    this.socketConfig = undefined;
    clearTimeout(this.reconnectTimer);
    this.retries = 0;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    this.status = "disconnected";
  }

  /* ------------------------------ Web API ---------------------------------- */

  private get apiBase(): string {
    return (this.opts.apiBaseUrl ?? "https://slack.com/api").replace(/\/$/, "");
  }

  async postMessage(input: { channel: string; text: string; threadTs?: string }): Promise<{ ok: boolean; ts?: string; channel?: string; error?: string }> {
    const token = this.secret(this.connector, "botToken");
    if (!token) throw new Error("Slack posting is disabled or missing a bot token");
    const text = toSlackMrkdwn(input.text);
    const done = this.noteSending(input.channel, text);
    try {
      const res = await this.fetchImpl(`${this.apiBase}/chat.postMessage`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ channel: input.channel, text, ...(input.threadTs ? { thread_ts: input.threadTs } : {}) }),
      });
      const body = (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as { ok: boolean; ts?: string; channel?: string; error?: string };
      if (!body.ok) throw new Error(`slack chat.postMessage failed: ${body.error ?? "unknown"}`);
      if (body.ts) this.notePosted({ channel: body.channel ?? input.channel, ts: body.ts });
      return body;
    } finally {
      done();
    }
  }
}
