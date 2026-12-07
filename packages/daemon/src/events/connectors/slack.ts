import type { ConnectorConfig } from "@helm/protocol";
import { hmacSha256Hex, safeEqual } from "../../util/crypto";
import { errorMessage, type Logger } from "../../util/log";
import type { BusIngestResult, EventBus } from "../bus";

export interface SlackConnectorOptions {
  bus: EventBus;
  logger: Logger;
  fetch?: typeof fetch;
  /** Resolved secrets (never persisted by the daemon). */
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

export interface SlackHttpResult {
  status: number;
  body?: unknown;
}

type Raw = Record<string, unknown>;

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
 * their requests flow through the deterministic bus (and, for side effects,
 * the policy engine). Supports both Socket Mode (outbound WebSocket via
 * `apps.connections.open`; no public URL) and the Events API webhook with
 * `X-Slack-Signature` v0 HMAC verification, `url_verification`, retry
 * dedupe, and self-bot suppression.
 */
export class SlackConnector {
  readonly connector: ConnectorConfig;
  private readonly fetchImpl: typeof fetch;
  private socket?: WebSocket;
  private stopped = false;
  private retries = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private botUserId?: string;
  private status: "connected" | "connecting" | "disconnected" | "error" = "disconnected";

  constructor(private readonly opts: SlackConnectorOptions) {
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.botUserId = opts.botUserId;
    this.connector = opts.bus.ensureConnector("slack", "Slack", {
      signingSecret: "env:SLACK_SIGNING_SECRET",
      botToken: "env:SLACK_BOT_TOKEN",
      appToken: "env:SLACK_APP_TOKEN",
    });
  }

  get configured(): { events: boolean; socketMode: boolean; canPost: boolean } {
    return { events: !!this.opts.signingSecret, socketMode: !!this.opts.appToken, canPost: !!this.opts.botToken };
  }

  get connectionStatus(): string {
    return this.status;
  }

  /* ---------------------------- Events API -------------------------------- */

  verifySignature(rawBody: string, headers: Headers): boolean {
    const secret = this.opts.signingSecret;
    if (!secret) return false;
    const ts = headers.get("x-slack-request-timestamp");
    const sig = headers.get("x-slack-signature");
    if (!ts || !sig) return false;
    const now = Math.floor((this.opts.clock?.() ?? new Date()).getTime() / 1000);
    if (!/^\d+$/.test(ts) || Math.abs(now - Number(ts)) > 300) return false;
    return safeEqual(`v0=${hmacSha256Hex(secret, `v0:${ts}:${rawBody}`)}`, sig);
  }

  handleHttp(rawBody: string, headers: Headers): SlackHttpResult {
    if (!this.opts.signingSecret) return { status: 503, body: { error: "slack signing secret not configured" } };
    if (!this.verifySignature(rawBody, headers)) return { status: 401, body: { error: "invalid slack signature" } };
    let payload: Raw;
    try {
      payload = JSON.parse(rawBody) as Raw;
    } catch {
      return { status: 400, body: { error: "invalid json" } };
    }
    if (payload.type === "url_verification") return { status: 200, body: { challenge: payload.challenge } };
    const result = this.handleEnvelope(payload);
    return { status: 200, body: { ok: true, ...(result ? { eventId: result.event.id, duplicate: result.duplicate, runId: result.runId } : { ignored: true }) } };
  }

  /** Normalize one `event_callback` payload into the bus. Returns undefined when suppressed. */
  handleEnvelope(payload: Raw): BusIngestResult | undefined {
    if (payload.type !== "event_callback") return undefined;
    const event = (payload.event ?? {}) as Raw;
    const auths = (payload.authorizations as Raw[] | undefined) ?? [];
    const botUser = this.botUserId ?? (auths.find((a) => a.is_bot)?.user_id as string | undefined);
    if (event.bot_id || (botUser && event.user === botUser)) return undefined;
    if (typeof event.subtype === "string" && IGNORED_SUBTYPES.has(event.subtype)) return undefined;
    if (event.type !== "message" && event.type !== "app_mention") return undefined;
    const text = String(event.text ?? "");
    const user = String(event.user ?? "");
    if (!user) return undefined;
    const channel = String(event.channel ?? "");
    // message + app_mention fire for the same post: dedupe on channel:ts, not event_id.
    const dedupeKey = event.ts ? `${channel}:${String(event.ts)}` : String(payload.event_id ?? crypto.randomUUID());
    const isOwner = !!this.opts.ownerUserId && user === this.opts.ownerUserId;
    const clean = botUser ? text.replaceAll(`<@${botUser}>`, "@helm").trim() : text.trim();
    return this.opts.bus.ingest(
      {
        source: "slack",
        connectorId: this.connector.id,
        dedupeKey,
        actorId: user,
        actorName: String((event.user_profile as Raw | undefined)?.display_name ?? (event.user_profile as Raw | undefined)?.real_name ?? user),
        isOwner,
        channelOrRepo: channel,
        summary: clean.slice(0, 500),
        payload: {
          team: payload.team_id,
          eventId: payload.event_id,
          type: event.type,
          channel,
          channelType: event.channel_type,
          ts: event.ts,
          threadTs: event.thread_ts ?? event.ts,
          text: clean,
        },
      },
      { body: `${clean}\n\n(Slack ${channel}, thread_ts ${String(event.thread_ts ?? event.ts ?? "")}; reply with slack_post_message)` },
    );
  }

  /* ---------------------------- Socket Mode -------------------------------- */

  async startSocketMode(): Promise<void> {
    if (!this.opts.appToken) return;
    this.stopped = false;
    await this.openSocket();
  }

  private async openSocket(): Promise<void> {
    if (this.stopped) return;
    this.status = "connecting";
    try {
      const res = await this.fetchImpl(`${this.apiBase}/apps.connections.open`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.opts.appToken}`, "content-type": "application/x-www-form-urlencoded" },
      });
      const body = (await res.json()) as { ok: boolean; url?: string; error?: string };
      if (!body.ok || !body.url) throw new Error(body.error ?? "apps.connections.open failed");
      const WS = this.opts.WebSocketImpl ?? WebSocket;
      const ws = new WS(body.url);
      this.socket = ws;
      ws.onmessage = (ev) => this.onSocketMessage(ws, typeof ev.data === "string" ? ev.data : String(ev.data));
      ws.onclose = () => {
        if (this.socket === ws) {
          this.socket = undefined;
          this.status = "disconnected";
          this.scheduleReconnect();
        }
      };
      ws.onerror = () => ws.close();
    } catch (e) {
      this.status = "error";
      this.opts.logger.warn("slack socket mode connect failed", { error: errorMessage(e) });
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.retries++, 6));
    this.reconnectTimer = setTimeout(() => void this.openSocket(), delay);
  }

  private onSocketMessage(ws: WebSocket, data: string): void {
    let msg: Raw;
    try {
      msg = JSON.parse(data) as Raw;
    } catch {
      return;
    }
    if (msg.envelope_id) ws.send(JSON.stringify({ envelope_id: msg.envelope_id }));
    if (msg.type === "hello") {
      this.status = "connected";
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
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.socket?.close();
    this.socket = undefined;
    this.status = "disconnected";
  }

  /* ------------------------------ Web API ---------------------------------- */

  private get apiBase(): string {
    return (this.opts.apiBaseUrl ?? "https://slack.com/api").replace(/\/$/, "");
  }

  async postMessage(input: { channel: string; text: string; threadTs?: string }): Promise<{ ok: boolean; ts?: string; channel?: string; error?: string }> {
    if (!this.opts.botToken) throw new Error("Slack bot token is not configured (SLACK_BOT_TOKEN)");
    const res = await this.fetchImpl(`${this.apiBase}/chat.postMessage`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.opts.botToken}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel: input.channel, text: input.text, ...(input.threadTs ? { thread_ts: input.threadTs } : {}) }),
    });
    const body = (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as { ok: boolean; ts?: string; channel?: string; error?: string };
    if (!body.ok) throw new Error(`slack chat.postMessage failed: ${body.error ?? "unknown"}`);
    return body;
  }
}
