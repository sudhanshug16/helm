import type { HelmCore } from "@helm/core";
import {
  HUB_TEMPLATE_APPLIED_KEY,
  HubTemplateAppliedStateSchema,
  type HubTemplateAppliedState,
  type HubTemplateCommand,
  type HubTemplateMcpSecret,
  type HubTemplateMcpServer,
  type McpServerConfig,
} from "@helm/protocol";

/** Legacy author tag recognized when migrating items originally created by the old Master Template. */
export const TEMPLATE_AUTHOR = "hub-template";

/** Commands that the person has not been shown yet, in one readable line. Empty when all were agreed. */
export const unseenCommands = (commands: readonly HubTemplateCommand[], agreed: readonly string[]): string =>
  commands.filter(({ command }) => !agreed.includes(command)).map(({ name, command }) => `${name} (${command})`).join(", ");

const SENSITIVE_HEADER = /^(authorization|proxy-authorization|cookie|x-api-key|api-key|apikey|x-auth-token|x-access-token|private-token)$|(token|secret|password|passwd|api[-_]?key|auth)/i;
const SENSITIVE_ENV = /(token|key|secret|password|passwd|auth|credential|cookie|session)/i;
const EMBEDDED_REF_RE = /\$\{(secret|env):([^}]+)\}/;
const CREDENTIAL_SHAPES = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}/,
  /\bhk_[A-Za-z0-9_-]{6,}/,
  /\b(?:xox[a-z]|xapp)-[A-Za-z0-9-]{6,}/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/,
  /\bglpat-[A-Za-z0-9_-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{20,}/,
  /\b(?:lin|pk|rk)_(?:api|live|test)_[A-Za-z0-9]{10,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];
const SENSITIVE_ARG_FLAG = /^--?[\w-]*(token|secret|password|passwd|api[-_]?key|auth|credential)[\w-]*$/i;
const SENSITIVE_ARG_INLINE = /^--?[\w-]*(token|secret|password|passwd|api[-_]?key|auth|credential)[\w-]*=/i;
const SENSITIVE_QUERY = /(token|secret|password|passwd|key|auth|sig|signature|session|code)/i;

const looksLikeCredential = (value: string) => CREDENTIAL_SHAPES.some((re) => re.test(value));
const truncate = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value);

/** Read legacy Master Template applied state (used once by CompanySetupEngine to seed adoption state). */
export function readAppliedState(core: Pick<HelmCore, "settings">): HubTemplateAppliedState | null {
  const parsed = HubTemplateAppliedStateSchema.safeParse(core.settings.get<unknown>(HUB_TEMPLATE_APPLIED_KEY, null));
  return parsed.success ? parsed.data : null;
}

/** Comparable form of a URL (case-insensitive host, no trailing slash or fragment). */
export function normalizeTemplateUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  } catch {
    return url.trim().replace(/\/+$/, "").toLowerCase();
  }
}

/** Secret reference for one MCP credential: `secret:<key>`, or `<prefix>${secret:<key>}`. */
export function templateSecretRef(secret: { key: string; prefix?: string | undefined }): string {
  return secret.prefix ? `${secret.prefix}\${secret:${secret.key}}` : `secret:${secret.key}`;
}

function scrubUrl(url: string): { url: string | undefined; redacted: number } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { url: undefined, redacted: 0 };
  }
  let redacted = 0;
  if (parsed.username || parsed.password) {
    parsed.username = "";
    parsed.password = "";
    redacted++;
  }
  for (const key of [...parsed.searchParams.keys()]) {
    if (SENSITIVE_QUERY.test(key) || looksLikeCredential(parsed.searchParams.get(key) ?? "")) {
      parsed.searchParams.delete(key);
      redacted++;
    }
  }
  if (parsed.hash && (SENSITIVE_QUERY.test(parsed.hash) || looksLikeCredential(parsed.hash))) {
    parsed.hash = "";
    redacted++;
  }
  if (looksLikeCredential(parsed.host) || looksLikeCredential(parsed.pathname)) return { url: undefined, redacted: redacted + 1 };
  return { url: parsed.toString(), redacted };
}

function secretFromValue(
  serverId: string,
  target: "header" | "env",
  name: string,
  value: string,
): { secret: HubTemplateMcpSecret | null; redacted: boolean } {
  const sensitive = (target === "header" ? SENSITIVE_HEADER : SENSITIVE_ENV).test(name);
  const label = target === "header" ? `${name} header` : name;
  const whole = /^(secret|env):(.+)$/.exec(value.trim());
  const embedded = EMBEDDED_REF_RE.exec(value);
  const keyFrom = (ref: string) => ref.trim().replace(/[^\w./-]+/g, "_").slice(0, 120) || `${serverId}_${name}`;
  if (whole || embedded) {
    const [, kind, ref] = (whole ?? embedded) as RegExpExecArray;
    const key = kind === "env" ? keyFrom(ref!.toLowerCase()) : keyFrom(ref!);
    const prefix = embedded && !whole ? value.slice(0, embedded.index) : "";
    return {
      secret: { key, label: truncate(`${label} for ${serverId}`, 120), target, name, ...(prefix ? { prefix: prefix.slice(0, 40) } : {}) },
      redacted: false,
    };
  }
  if (!sensitive && !looksLikeCredential(value)) return { secret: null, redacted: false };
  const bearer = /^(bearer|token|basic)\s+/i.exec(value);
  return {
    secret: {
      key: `${serverId}_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`.slice(0, 120),
      label: truncate(`${label} for ${serverId}`, 120),
      hint: "Converted from a shared credential — add your own.",
      target,
      name,
      ...(bearer ? { prefix: bearer[0].slice(0, 40) } : {}),
    },
    redacted: true,
  };
}

export interface McpExport {
  server: HubTemplateMcpServer;
  /** Raw credential values stripped (each became a `requiredSecrets` placeholder). */
  redacted: number;
}

/** Export one MCP connection for Company Setup with literal credentials reduced to per-teammate prompts. */
export function exportMcpServer(cfg: McpServerConfig): McpExport | null {
  let redacted = 0;
  const secrets = new Map<string, HubTemplateMcpSecret>();
  const add = (target: "header" | "env", entries: Record<string, string>) => {
    for (const [name, value] of Object.entries(entries)) {
      const result = secretFromValue(cfg.id, target, name, value);
      if (result.redacted) redacted++;
      if (result.secret && !secrets.has(`${target}:${name}`)) secrets.set(`${target}:${name}`, result.secret);
    }
  };
  let url: string | undefined;
  if (cfg.transport === "http") {
    if (!cfg.url) return null;
    const scrubbed = scrubUrl(cfg.url);
    if (!scrubbed.url) return null;
    url = scrubbed.url;
    redacted += scrubbed.redacted;
    add("header", cfg.headers);
  } else {
    add("env", cfg.env);
  }
  const args: string[] = [];
  if (cfg.transport === "stdio") {
    for (let i = 0; i < cfg.args.length; i++) {
      const arg = cfg.args[i]!;
      if (SENSITIVE_ARG_FLAG.test(arg) && i + 1 < cfg.args.length) {
        args.push(arg);
        i++;
        redacted++;
        continue;
      }
      if (SENSITIVE_ARG_INLINE.test(arg) || looksLikeCredential(arg)) {
        redacted++;
        continue;
      }
      args.push(arg);
    }
  }
  const command = cfg.command?.trim();
  if (cfg.transport === "stdio" && !command) return null;
  const requiredSecrets = [...secrets.values()];
  const oauth = cfg.transport === "http" && cfg.oauth && cfg.oauth.enabled !== false
    ? { enabled: true, ...(cfg.oauth.scopes.length ? { scopes: [...cfg.oauth.scopes] } : {}) }
    : undefined;
  return {
    server: {
      id: cfg.id,
      name: truncate(cfg.name.trim() || cfg.id, 120),
      transport: cfg.transport,
      ...(url ? { url } : {}),
      ...(cfg.transport === "stdio" ? { command: command!, ...(args.length ? { args } : {}) } : {}),
      ...(requiredSecrets.length ? { requiredSecrets } : {}),
      ...(oauth ? { oauth } : {}),
    },
    redacted,
  };
}
