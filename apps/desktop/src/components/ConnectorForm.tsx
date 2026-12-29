import { useEffect, useState } from "react";
import { ChevronDown, Eye, EyeOff, KeyRound, Trash2 } from "lucide-react";
import { ConnectorKind, type ConnectorConfig } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { connectorLabel, placeLabel, storedConnectorName } from "../lib/presentation";
import { upsert, useHelmStore } from "../store/useHelmStore";
import { cx, Modal, Pill, Segmented, Spinner, Toggle, useAction } from "./ui";

export interface SecretFieldValue {
  /** Existing `secret:<name>` or `env:<VAR>` reference (when not pasting a new raw value). */
  ref: string;
  /** Raw credential typed/pasted by the user — saved via `secrets.set` on submit, never stored in SQLite. */
  raw: string;
}

const emptySecret = (ref = ""): SecretFieldValue => ({ ref, raw: "" });

const str = (value: unknown): string => (typeof value === "string" ? value : "");

const KNOWN_KEYS: Record<ConnectorKind, readonly string[]> = {
  slack: ["socketMode", "appToken", "botToken", "signingSecret", "ownerUserId", "botUserId"],
  github: ["webhookSecret", "reviewerLogin"],
  webhook: ["secret"],
  cron: [],
  android: [],
  board: [],
  internal: [],
};

export function sanitizeSecretSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "connector";
}

export function buildConnectorConfig(input: {
  kind: ConnectorKind;
  base: Record<string, unknown>;
  slack: { socketMode: boolean; appToken: string; botToken: string; signingSecret: string; ownerUserId: string; botUserId: string };
  github: { webhookSecret: string; reviewerLogin: string };
  webhook: { secret: string };
}): Record<string, unknown> {
  // Preserve unknown/custom keys from base while overwriting known fields cleanly.
  const next: Record<string, unknown> = {};
  const known = new Set(KNOWN_KEYS[input.kind]);
  for (const [k, v] of Object.entries(input.base)) {
    if (!known.has(k)) next[k] = v;
  }
  const setOpt = (key: string, value: string) => {
    const trimmed = value.trim();
    if (trimmed) next[key] = trimmed;
  };
  if (input.kind === "slack") {
    next.socketMode = input.slack.socketMode;
    setOpt("appToken", input.slack.appToken);
    setOpt("botToken", input.slack.botToken);
    setOpt("signingSecret", input.slack.signingSecret);
    setOpt("ownerUserId", input.slack.ownerUserId);
    setOpt("botUserId", input.slack.botUserId);
  } else if (input.kind === "github") {
    setOpt("webhookSecret", input.github.webhookSecret);
    setOpt("reviewerLogin", input.github.reviewerLogin);
  } else if (input.kind === "webhook") {
    setOpt("secret", input.webhook.secret);
  }
  return next;
}

function SecretRefInput({
  label,
  required,
  value,
  onChange,
  secrets,
  placeholder,
  hint,
  defaultSecretName,
}: {
  label: string;
  required?: boolean;
  value: SecretFieldValue;
  onChange: (next: SecretFieldValue) => void;
  secrets: string[];
  placeholder: string;
  hint: string;
  defaultSecretName: string;
}) {
  const [mode, setMode] = useState<"paste" | "ref">(value.ref ? "ref" : "paste");
  const [shown, setShown] = useState(false);
  const isStored = value.ref.startsWith("secret:") || value.ref.startsWith("env:");
  return <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-field/50 p-3">
    <div className="flex items-center gap-2">
      <span className="flex items-center gap-1.5 text-xs font-medium text-fg">
        <KeyRound size={11} className="text-fg-3" />
        {label}
        {required && <span className="text-warn">*</span>}
      </span>
      {isStored && mode === "paste" && !value.raw && <Pill tone="ok" className="ml-1">{value.ref}</Pill>}
      <div className="ml-auto flex gap-1 text-2xs">
        <button type="button" onClick={() => setMode("paste")}
          className={cx("rounded px-1.5 py-0.5 transition-colors", mode === "paste" ? "bg-active text-fg" : "text-fg-3 hover:text-fg-2")}>
          Paste token
        </button>
        <button type="button" onClick={() => setMode("ref")}
          className={cx("rounded px-1.5 py-0.5 transition-colors", mode === "ref" ? "bg-active text-fg" : "text-fg-3 hover:text-fg-2")}>
          Use ref
        </button>
      </div>
    </div>
    {mode === "paste" ? (
      <div className="relative">
        <input
          className="field pr-9 font-mono text-sm"
          type={shown ? "text" : "password"}
          autoComplete="new-password"
          spellCheck={false}
          value={value.raw}
          onChange={(e) => onChange({ ...value, raw: e.target.value })}
          placeholder={isStored ? `Leave blank to keep ${value.ref}, or paste new token…` : placeholder}
        />
        <button type="button" className="icon-btn absolute top-1/2 right-1 size-7 -translate-y-1/2" tabIndex={-1}
          aria-label={shown ? `Hide ${label}` : `Show ${label}`} title={shown ? "Hide" : "Show"} onClick={() => setShown((v) => !v)}>
          {shown ? <EyeOff size={13} /> : <Eye size={13} />}
        </button>
      </div>
    ) : (
      <div className="flex gap-2">
        <input
          className="field min-w-0 flex-1 font-mono text-sm"
          spellCheck={false}
          value={value.ref}
          onChange={(e) => onChange({ ref: e.target.value, raw: "" })}
          placeholder={`secret:${defaultSecretName} or env:…`}
        />
        {secrets.length > 0 && (
          <select
            aria-label={`Choose stored secret for ${label}`}
            className="field w-[150px] font-mono text-xs"
            value={value.ref.startsWith("secret:") ? value.ref : ""}
            onChange={(e) => { if (e.target.value) onChange({ ref: e.target.value, raw: "" }); }}
          >
            <option value="">Stored secrets…</option>
            {secrets.map((name) => <option key={name} value={`secret:${name}`}>secret:{name}</option>)}
          </select>
        )}
      </div>
    )}
    <p className="text-2xs leading-4 text-fg-3">
      {hint}
      {mode === "paste" && value.raw.trim() ? <> · Will save securely to this pod as <span className="font-mono text-fg-2">secret:{defaultSecretName}</span>.</> : null}
    </p>
  </div>;
}

export function ConnectorEditor({ connector, close }: { connector?: ConnectorConfig; close: () => void }) {
  const { call, callSystem, origin, notify } = useHelmStore(useShallow((state) => ({
    call: state.call, callSystem: state.callSystem, origin: state.origin, notify: state.notify,
  })));
  const initial = (connector?.config ?? {}) as Record<string, unknown>;
  const [name, setName] = useState(connector ? connectorLabel(connector) : "");
  const [kind, setKind] = useState<ConnectorKind>(connector?.kind ?? "slack");
  const [enabled, setEnabled] = useState(connector?.enabled ?? true);
  const [secrets, setSecrets] = useState<string[]>([]);
  const [showRaw, setShowRaw] = useState(false);
  const [rawJson, setRawJson] = useState(() => JSON.stringify(initial, null, 2));
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [socketMode, setSocketMode] = useState<boolean>(initial.socketMode !== false);
  const [slackAppToken, setSlackAppToken] = useState<SecretFieldValue>(() => emptySecret(str(initial.appToken)));
  const [slackBotToken, setSlackBotToken] = useState<SecretFieldValue>(() => emptySecret(str(initial.botToken)));
  const [slackSigningSecret, setSlackSigningSecret] = useState<SecretFieldValue>(() => emptySecret(str(initial.signingSecret)));
  const [slackOwnerUserId, setSlackOwnerUserId] = useState(() => str(initial.ownerUserId));
  const [slackBotUserId, setSlackBotUserId] = useState(() => str(initial.botUserId));

  const [githubWebhookSecret, setGithubWebhookSecret] = useState<SecretFieldValue>(() => emptySecret(str(initial.webhookSecret)));
  const [githubReviewerLogin, setGithubReviewerLogin] = useState(() => str(initial.reviewerLogin));

  const [webhookSecret, setWebhookSecret] = useState<SecretFieldValue>(() => emptySecret(str(initial.secret)));

  const rawJsonError = (() => {
    if (!showRaw) return undefined;
    try {
      const parsed: unknown = JSON.parse(rawJson || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "Connector settings must be a JSON object.";
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : "Invalid JSON";
    }
  })();

  const action = useAction();

  useEffect(() => {
    const controller = new AbortController();
    void callSystem("secrets.list", {}, controller.signal)
      .then((res) => { if (!controller.signal.aborted) setSecrets(res.names); })
      .catch(() => {});
    return () => controller.abort();
  }, [callSystem]);

  const slug = sanitizeSecretSlug(name || kind);
  const defaultSecret = (suffix: string) => (slug === kind ? `${kind}_${suffix}` : `${kind}_${slug}_${suffix}`);

  async function resolveSecret(field: SecretFieldValue, secretName: string): Promise<string> {
    const raw = field.raw.trim();
    if (raw) {
      const { ref } = await callSystem("secrets.set", { name: secretName, value: raw });
      return ref;
    }
    return field.ref.trim();
  }

  return <Modal
    title={connector ? `Edit ${connectorLabel(connector)}` : "Add connector"}
    description="Connect Slack, GitHub, webhooks, cron, or Android to Helm's zero-LLM event bus."
    onClose={close}
    width={560}
  >
    <form className="flex flex-col gap-4" onSubmit={(event) => {
      event.preventDefault();
      void action.run(async () => {
        let config: Record<string, unknown>;
        if (showRaw) {
          config = JSON.parse(rawJson || "{}") as Record<string, unknown>;
        } else {
          const appToken = kind === "slack" ? await resolveSecret(slackAppToken, defaultSecret("app_token")) : "";
          const botToken = kind === "slack" ? await resolveSecret(slackBotToken, defaultSecret("bot_token")) : "";
          const signingSecret = kind === "slack" ? await resolveSecret(slackSigningSecret, defaultSecret("signing_secret")) : "";
          const ghSecret = kind === "github" ? await resolveSecret(githubWebhookSecret, defaultSecret("webhook_secret")) : "";
          const whSecret = kind === "webhook" ? await resolveSecret(webhookSecret, defaultSecret("secret")) : "";
          config = buildConnectorConfig({
            kind,
            base: initial,
            slack: { socketMode, appToken, botToken, signingSecret, ownerUserId: slackOwnerUserId, botUserId: slackBotUserId },
            github: { webhookSecret: ghSecret, reviewerLogin: githubReviewerLogin },
            webhook: { secret: whSecret },
          });
        }
        const trimmedName = name.trim() || placeLabel(kind);
        const result = await call("connectors.upsert", {
          connector: { id: connector?.id, kind, name: storedConnectorName(kind, trimmedName), enabled, config },
        });
        useHelmStore.setState((state) => ({ connectors: upsert(state.connectors, result.connector) }));
        notify(`${trimmedName} saved`);
        close();
      });
    }}>
      <div className="grid grid-cols-2 gap-3">
        <label className="label">Name
          <input className="field" autoFocus required value={name} onChange={(e) => setName(e.target.value)} placeholder={`Team ${placeLabel(kind)}`} />
        </label>
        <label className="label">Kind
          <select className="field" value={kind} disabled={!!connector} onChange={(e) => {
            const nextKind = ConnectorKind.parse(e.target.value);
            setKind(nextKind);
            if (!name.trim()) setName(placeLabel(nextKind));
          }}>
            {ConnectorKind.options.map((item) => <option key={item} value={item}>{placeLabel(item)}</option>)}
          </select>
        </label>
      </div>

      {!showRaw && kind === "slack" && <div className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <span className="text-xs font-medium text-fg-2">Connection mode</span>
          <span className="ml-auto">
            <Segmented
              label="Slack mode"
              size="sm"
              value={socketMode ? "socket" : "webhook"}
              onChange={(v) => setSocketMode(v === "socket")}
              options={[
                { value: "socket", label: "Socket Mode (recommended)" },
                { value: "webhook", label: "Events Webhook" },
              ]}
            />
          </span>
        </div>
        <p className="-mt-1.5 text-2xs text-fg-3">
          {socketMode
            ? "Outbound WebSocket from the anchor pod — no public URL or open port required."
            : <>Slack sends HTTP events to <span className="font-mono text-fg-2">{origin}/api/events/slack</span> (requires Signing Secret).</>}
        </p>

        {socketMode && (
          <SecretRefInput
            label="App-Level Token (xapp-…)"
            required
            value={slackAppToken}
            onChange={setSlackAppToken}
            secrets={secrets}
            defaultSecretName={defaultSecret("app_token")}
            placeholder="xapp-1-…"
            hint="Slack app → Basic Information → App-Level Tokens (scope: connections:write)."
          />
        )}

        <SecretRefInput
          label="Bot Token (xoxb-…)"
          required
          value={slackBotToken}
          onChange={setSlackBotToken}
          secrets={secrets}
          defaultSecretName={defaultSecret("bot_token")}
          placeholder="xoxb-…"
          hint="OAuth & Permissions → Bot User OAuth Token (chat:write, app_mentions:read, im/mpim/channels/groups:history)."
        />

        {!socketMode && (
          <SecretRefInput
            label="Signing Secret"
            required
            value={slackSigningSecret}
            onChange={setSlackSigningSecret}
            secrets={secrets}
            defaultSecretName={defaultSecret("signing_secret")}
            placeholder="32-char Slack signing secret"
            hint="Basic Information → App Credentials → Signing Secret (verifies X-Slack-Signature)."
          />
        )}

        <div className="grid grid-cols-2 gap-3">
          <label className="label">Your Slack Member ID <span className="font-normal text-fg-3">(optional)</span>
            <input className="field font-mono text-sm" value={slackOwnerUserId} onChange={(e) => setSlackOwnerUserId(e.target.value)}
              placeholder="U0123ABCD" spellCheck={false} />
            <span className="text-2xs font-normal text-fg-3">Slack profile → More → Copy member ID. Marks your messages as Owner.</span>
          </label>
          <label className="label">Bot User ID <span className="font-normal text-fg-3">(optional)</span>
            <input className="field font-mono text-sm" value={slackBotUserId} onChange={(e) => setSlackBotUserId(e.target.value)}
              placeholder="Auto-detected" spellCheck={false} />
            <span className="text-2xs font-normal text-fg-3">Auto-detected from Slack events to prevent self-reply loops.</span>
          </label>
        </div>

        <details className="rounded-lg border border-line bg-field/40 px-3 py-2 text-xs text-fg-3">
          <summary className="flex cursor-pointer items-center gap-1.5 font-medium text-fg-2 select-none">
            <ChevronDown size={12} /> Required Slack app scopes & events
          </summary>
          <div className="mt-2 flex flex-col gap-1.5 text-2xs leading-4">
            <p><strong className="text-fg-2">App-Level Token:</strong> <span className="font-mono">connections:write</span> (with Socket Mode enabled)</p>
            <p><strong className="text-fg-2">Bot Token Scopes:</strong> <span className="font-mono">chat:write</span>, <span className="font-mono">app_mentions:read</span>, <span className="font-mono">im:history</span>, <span className="font-mono">mpim:history</span>, <span className="font-mono">channels:history</span>, <span className="font-mono">groups:history</span></p>
            <p><strong className="text-fg-2">Subscribe to Bot Events:</strong> <span className="font-mono">app_mention</span>, <span className="font-mono">message.im</span>, <span className="font-mono">message.mpim</span>, <span className="font-mono">message.channels</span>, <span className="font-mono">message.groups</span></p>
          </div>
        </details>
      </div>}

      {!showRaw && kind === "github" && <div className="flex flex-col gap-3">
        <p className="text-xs text-fg-3">
          For an internet-exposed, durable endpoint that queues events while pods sleep, use a Helm Hub webhook (<span className="font-mono text-fg-2">/webhooks/&lt;slug&gt;</span>, recommended — configure under Settings → Integrations → GitHub PRs or Helm Hub webhooks).
        </p>
        <p className="text-xs text-fg-3">
          For direct pod delivery instead, point your GitHub repository or organization webhook to <span className="font-mono text-fg-2 selectable">{origin}/api/webhooks/github</span> (Content type: <span className="font-mono">application/json</span>). Tracks PRs by <span className="font-mono">T-N</span> keys, CI status, and automated reviews with zero LLM calls.
        </p>
        <SecretRefInput
          label="Webhook Secret"
          required
          value={githubWebhookSecret}
          onChange={setGithubWebhookSecret}
          secrets={secrets}
          defaultSecretName={defaultSecret("webhook_secret")}
          placeholder="Shared webhook secret"
          hint="Must match the Secret set in GitHub → Settings → Webhooks (verifies X-Hub-Signature-256)."
        />
        <label className="label">Automated reviewer login <span className="font-normal text-fg-3">(optional)</span>
          <input className="field font-mono text-sm" value={githubReviewerLogin} onChange={(e) => setGithubReviewerLogin(e.target.value)}
            placeholder="chatgpt-codex-connector[bot]" spellCheck={false} />
          <span className="text-2xs font-normal text-fg-3">GitHub login whose review comments flip a PR's automated review state to clean.</span>
        </label>
      </div>}

      {!showRaw && kind === "webhook" && <div className="flex flex-col gap-3">
        <p className="text-xs text-fg-3">
          Accepts generic JSON POST events at <span className="font-mono text-fg-2 selectable">{origin}/api/events/webhook</span> and passes them through your routing rules.
        </p>
        <SecretRefInput
          label="Shared Secret"
          value={webhookSecret}
          onChange={setWebhookSecret}
          secrets={secrets}
          defaultSecretName={defaultSecret("secret")}
          placeholder="Optional verification secret"
          hint="Optional Bearer / HMAC secret required from callers posting to this webhook."
        />
      </div>}

      {!showRaw && kind === "cron" && (
        <p className="rounded-lg border border-line bg-field/40 p-3 text-xs leading-5 text-fg-3">
          Scheduled jobs run automatically on the mesh anchor pod with fenced leases (so jobs never fire twice across pods). No credentials are needed — just keep this connector enabled and add routing rules for <span className="font-mono text-fg-2">cron</span> events.
        </p>
      )}

      {!showRaw && kind === "android" && (
        <p className="rounded-lg border border-line bg-field/40 p-3 text-xs leading-5 text-fg-3">
          Receives notifications and SMS from the Helm Android app over your tailnet. Pair your phone with this pod's address and pairing token — no extra connector credentials are needed here.
        </p>
      )}

      {showRaw && (
        <div className="flex flex-col gap-1.5">
          <label className="label">Raw settings (JSON)
            <textarea className={cx("field font-mono text-sm", rawJsonError && "border-bad")} rows={7} value={rawJson}
              aria-invalid={!!rawJsonError} onChange={(e) => setRawJson(e.target.value)} spellCheck={false} />
          </label>
          {rawJsonError
            ? <p role="alert" className="text-2xs text-bad">{rawJsonError}</p>
            : <p className="text-2xs text-fg-3">Reference credentials with <span className="font-mono">secret:name</span> or <span className="font-mono">env:VAR</span> — raw secrets are rejected.</p>}
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
        <button type="button" className="text-2xs text-fg-3 underline decoration-line-2 underline-offset-2 hover:text-fg-2" onClick={() => {
          if (!showRaw) {
            const preview = buildConnectorConfig({
              kind,
              base: initial,
              slack: { socketMode, appToken: slackAppToken.ref, botToken: slackBotToken.ref, signingSecret: slackSigningSecret.ref, ownerUserId: slackOwnerUserId, botUserId: slackBotUserId },
              github: { webhookSecret: githubWebhookSecret.ref, reviewerLogin: githubReviewerLogin },
              webhook: { secret: webhookSecret.ref },
            });
            setRawJson(JSON.stringify(preview, null, 2));
          }
          setShowRaw((v) => !v);
        }}>{showRaw ? "Use guided form" : "Edit raw JSON"}</button>
      </div>

      <div className="flex items-center gap-2 border-t border-line pt-4">
        {connector && (confirmDelete
          ? <button type="button" className="btn btn-danger" disabled={action.busy} onClick={() => void action.run(async () => {
            await call("connectors.delete", { id: connector.id });
            useHelmStore.setState((state) => ({ connectors: state.connectors.filter((c) => c.id !== connector.id) }));
            notify(`Deleted ${connectorLabel(connector)}`);
            close();
          })}><Trash2 size={13} /> Confirm delete</button>
          : <button type="button" className="btn btn-ghost text-fg-3 hover:text-bad" onClick={() => setConfirmDelete(true)}><Trash2 size={13} /> Delete</button>)}
        <button type="button" className="btn btn-ghost ml-auto" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy || !!rawJsonError}>
          {action.busy && <Spinner size={12} className="text-primary-ink" />} Save connector
        </button>
      </div>
    </form>
  </Modal>;
}
