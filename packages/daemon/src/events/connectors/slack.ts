import type { HelmCore } from "@helm/core";
import type { ConnectorConfig, ConnectorStatus } from "@helm/protocol";
import type { SecretStore } from "../../secrets";
import { hmacSha256Hex, safeEqual } from "../../util/crypto";
import { errorMessage, type Logger } from "../../util/log";
import type { BusIngestResult, EventBus } from "../bus";
import { configString, connectorSecret, publishConnectorStatus } from "./config";

export interface SlackConnectorOptions {
  core: HelmCore;
  secrets: SecretStore;
  isAnchor: () => boolean;
  socketMode?: boolean;
  bus: EventBus;
  logger: Logger;
  fetch?: typeof fetch;
  /** Local credential fallbacks. */
  signingSecret?: string;
  botToken?: string;
  appToken?: string;
  ownerUserId?: string;
  botUserId?: string;
  apiBaseUrl?: string;
  /** Injectable WebSocket constructor (tests). */
  WebSocketImpl?: typeof WebSocket;
  clock?: () => Date;
}

export interface ParsedSlackMessage {
  team?: string;
  eventId?: string;
  type: "message" | "app_mention";
  channel: string;
  channelType?: string;
  ts: string;
  threadTs: string;
  user: string;
  actorName: string;
  isOwner: boolean;
  text: string;
  dedupeKey: string;
}

export interface SlackHttpResult {
  status: number;
  body?: unknown;
}

type Raw = Record<string, unknown>;
interface SocketConfig {
  connector: ConnectorConfig;
  appToken: string;
}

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

/**
 * Slack connector — collaborative by default: teammates DM / mention Helm and
 * their requests flow through the deterministic bus. Supports both Socket Mode (outbound WebSocket via
 * `apps.connections.open`; no public URL) and the Events API webhook with
 * `X-Slack-Signature` v0 HMAC verification, `url_verification`, retry
 * dedupe, and self-bot suppression.
 */
export class SlackConnector {
  private readonly fetchImpl: typeof fetch;
  private socket?: WebSocket;
  private socketConfig?: SocketConfig;
  private httpConfig?: { id: string; secret?: string };
  private socketModeStarted = false;
  private retries = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private status: ConnectorStatus = "disconnected";

  constructor(private readonly opts: SlackConnectorOptions) {
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
    if (!opts.core.events.hasConnectorKind("slack")) {
      opts.bus.ensureConnector("slack", "Slack", {
        signingSecret: "env:SLACK_SIGNING_SECRET",
        botToken: "env:SLACK_BOT_TOKEN",
        appToken: "env:SLACK_APP_TOKEN",
      });
    }
  }

  get connector(): ConnectorConfig | undefined {
    return this.opts.core.events.getConnectorByKind("slack", "Slack");
  }

  private secret(connector: ConnectorConfig | undefined, key: "signingSecret" | "appToken" | "botToken"): string | undefined {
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

  get configured(): { events: boolean; socketMode: boolean; canPost: boolean } {
    const connector = this.connector;
    return {
      events: !!this.secret(connector, "signingSecret"),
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

  /* ---------------------------- Events API -------------------------------- */

  verifySignature(rawBody: string, headers: Headers, secret = this.secret(this.connector, "signingSecret")): boolean {
    if (!secret) return false;
    const ts = headers.get("x-slack-request-timestamp");
    const sig = headers.get("x-slack-signature");
    if (!ts || !sig) return false;
    const now = Math.floor((this.opts.clock?.() ?? new Date()).getTime() / 1000);
    if (!/^\d+$/.test(ts) || Math.abs(now - Number(ts)) > 300) return false;
    return safeEqual(`v0=${hmacSha256Hex(secret, `v0:${ts}:${rawBody}`)}`, sig);
  }

  handleHttp(rawBody: string, headers: Headers): SlackHttpResult {
    const connector = this.connector;
    const secret = this.secret(connector, "signingSecret");
    if (!connector || !secret) return { status: 503, body: { error: "slack events are disabled or missing a signing secret" } };
    if (!this.verifySignature(rawBody, headers, secret)) return { status: 401, body: { error: "invalid slack signature" } };
    let payload: Raw;
    try {
      payload = JSON.parse(rawBody) as Raw;
    } catch {
      if (!this.socketConfig) this.setStatus(connector, "error", "Invalid Slack webhook JSON");
      return { status: 400, body: { error: "invalid json" } };
    }
    if (!this.socketConfig) this.setStatus(connector, "connected");
    if (payload.type === "url_verification") return { status: 200, body: { challenge: payload.challenge } };
    const result = this.handleEnvelope(payload);
    return { status: 200, body: { ok: true, ...(result ? { eventId: result.event.id, duplicate: result.duplicate, runId: result.runId } : { ignored: true }) } };
  }

  /**
   * Parse and filter one Slack `event_callback` payload (applying self-bot suppression,
   * ignored subtypes, owner resolution, and `@helm` mention normalization).
   * Shared by direct Slack webhooks, Socket Mode, and Hub-relayed Slack events.
   */
  parseEnvelope(payload: Raw): ParsedSlackMessage | undefined {
    const connector = this.connector;
    if (!connector?.enabled || payload.type !== "event_callback") return undefined;
    const event = (payload.event ?? {}) as Raw;
    const auths = (payload.authorizations as Raw[] | undefined) ?? [];
    const botUser = configString(connector, "botUserId") ?? this.opts.botUserId ??
      (auths.find((a) => a.is_bot)?.user_id as string | undefined);
    if (event.bot_id || (botUser && event.user === botUser)) return undefined;
    if (typeof event.subtype === "string" && IGNORED_SUBTYPES.has(event.subtype)) return undefined;
    if (event.type !== "message" && event.type !== "app_mention") return undefined;
    const text = String(event.text ?? "");
    const user = String(event.user ?? "");
    if (!user) return undefined;
    const channel = String(event.channel ?? "");
    const ts = event.ts ? String(event.ts) : "";
    const threadTs = String(event.thread_ts ?? event.ts ?? "");
    // message + app_mention fire for the same post: dedupe on channel:ts, not event_id.
    const dedupeKey = ts ? `${channel}:${ts}` : String(payload.event_id ?? crypto.randomUUID());
    const owner = configString(connector, "ownerUserId") ?? this.opts.ownerUserId;
    const isOwner = !!owner && user === owner;
    const clean = botUser ? text.replaceAll(`<@${botUser}>`, "@helm").trim() : text.trim();
    const actorName = String(
      (event.user_profile as Raw | undefined)?.display_name ??
        (event.user_profile as Raw | undefined)?.real_name ??
        user,
    );
    return {
      team: typeof payload.team_id === "string" ? payload.team_id : undefined,
      eventId: typeof payload.event_id === "string" ? payload.event_id : undefined,
      type: event.type,
      channel,
      channelType: typeof event.channel_type === "string" ? event.channel_type : undefined,
      ts,
      threadTs,
      user,
      actorName,
      isOwner,
      text: clean,
      dedupeKey,
    };
  }

  /** Normalize one `event_callback` payload into the bus. Returns undefined when suppressed. */
  handleEnvelope(payload: Raw): BusIngestResult | undefined {
    const connector = this.connector;
    const parsed = this.parseEnvelope(payload);
    if (!connector || !parsed) return undefined;
    return this.opts.bus.ingest(
      {
        source: "slack",
        connectorId: connector.id,
        dedupeKey: parsed.dedupeKey,
        actorId: parsed.user,
        actorName: parsed.actorName,
        isOwner: parsed.isOwner,
        channelOrRepo: parsed.channel,
        summary: parsed.text.slice(0, 500),
        payload: {
          team: parsed.team,
          eventId: parsed.eventId,
          type: parsed.type,
          channel: parsed.channel,
          channelType: parsed.channelType,
          ts: parsed.ts || undefined,
          threadTs: parsed.threadTs || undefined,
          text: parsed.text,
        },
      },
      { body: `${parsed.text}\n\n(Slack ${parsed.channel}, thread_ts ${parsed.threadTs}; reply with slack_post_message)` },
    );
  }

  /* ---------------------------- Socket Mode -------------------------------- */

  async startSocketMode(): Promise<void> {
    this.socketModeStarted = true;
    await this.reload();
  }

  async reload(force = false): Promise<void> {
    const connector = this.connector;
    const appToken = this.socketToken(connector);
    const signingSecret = this.secret(connector, "signingSecret");
    const httpChanged = this.httpConfig?.id !== connector?.id || this.httpConfig?.secret !== signingSecret;
    this.httpConfig = connector ? { id: connector.id, secret: signingSecret } : undefined;
    const next = this.socketModeStarted && connector && appToken && this.opts.isAnchor()
      ? { connector, appToken } : undefined;
    const current = this.socketConfig;
    if (!force && next && current?.connector.id === next.connector.id && current.appToken === next.appToken) return;
    if (!next && !current) {
      if (connector && (httpChanged || !connector.enabled || !signingSecret)) {
        this.setStatus(connector, connector.enabled ? "disconnected" : "disabled");
      } else if (!connector) this.status = "disconnected";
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
    if (this.socketConfig !== config || !this.opts.isAnchor()) return;
    this.setStatus(config.connector, "connecting");
    try {
      const res = await this.fetchImpl(`${this.apiBase}/apps.connections.open`, {
        method: "POST",
        headers: { authorization: `Bearer ${config.appToken}`, "content-type": "application/x-www-form-urlencoded" },
      });
      const body = (await res.json()) as { ok: boolean; url?: string; error?: string };
      if (this.socketConfig !== config || !this.opts.isAnchor()) return;
      if (!body.ok || !body.url) throw new Error(body.error ?? "apps.connections.open failed");
      const WS = this.opts.WebSocketImpl ?? WebSocket;
      const ws = new WS(body.url);
      this.socket = ws;
      ws.onmessage = (ev) => {
        if (this.socket === ws && this.opts.isAnchor()) {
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
    if (msg.envelope_id) ws.send(JSON.stringify({ envelope_id: msg.envelope_id }));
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
        this.opts.logger.error("slack socket event failed", { error: errorMessage(e) });
      }
    }
  }

  stop(): void {
    this.socketModeStarted = false;
    this.httpConfig = undefined;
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
    const res = await this.fetchImpl(`${this.apiBase}/chat.postMessage`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel: input.channel, text: input.text, ...(input.threadTs ? { thread_ts: input.threadTs } : {}) }),
    });
    const body = (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as { ok: boolean; ts?: string; channel?: string; error?: string };
    if (!body.ok) throw new Error(`slack chat.postMessage failed: ${body.error ?? "unknown"}`);
    return body;
  }
}
