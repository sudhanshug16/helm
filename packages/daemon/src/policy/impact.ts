import type { ImpactTier } from "@helm/protocol";
import { isAbsolute, relative, resolve } from "node:path";
import { tmpdir } from "node:os";

/** A harness action (shell command, file edit / delete, fetch) classified for the authorization judge. */
export interface HarnessImpact {
  impactTier: ImpactTier;
  /** Dotted action key for habits (`git.force_push`, `fs.delete_outside_workspace`, `http.post`). */
  actionKey: string;
  /** Narrow target for habit matching (branch, host, path). */
  target: string;
}

const NORMAL = (actionKey: string, target: string): HarnessImpact => ({ impactTier: "normal", actionKey, target });

/** Credential files (`.env`, SSH / cloud keys, token stores): touching them is never routine. */
export const CREDENTIAL_PATH = /(^|[\s/"'=])(\.env(\.[\w-]+)?|id_rsa|id_ed25519|id_ecdsa|\.ssh\/|\.aws\/|\.gnupg\/|\.netrc|\.npmrc|\.pgpass|\.git-credentials|credentials\.json)([\s"']|$)/i;

const credentialPath = (text: string): string | undefined => {
  const m = CREDENTIAL_PATH.exec(text);
  if (!m) return undefined;
  const token = text.split(/\s+/).find((w) => CREDENTIAL_PATH.test(` ${w} `));
  return (token ?? m[2] ?? text).replace(/^["']|["']$/g, "");
};

const words = (cmd: string): string[] => cmd.trim().split(/\s+/).filter(Boolean).map((w) => w.replace(/^['"]|['"]$/g, ""));

/** Split a compound shell command on `;`, `&&`, `||`, `|` (quotes are not parsed; good enough to find verbs). */
const segments = (cmd: string): string[] => cmd.split(/\s*(?:&&|\|\||;|\|)\s*/).map((s) => s.trim()).filter(Boolean);

function gitPushImpact(args: string[]): HarnessImpact | undefined {
  const force = args.some((a) => a === "-f" || a === "--force" || a.startsWith("--force-with-lease") || a === "--force-if-includes" || /^\+/.test(a));
  const del = args.some((a) => a === "-d" || a === "--delete") || args.some((a) => /^:[^:]+$/.test(a));
  const positional = args.filter((a) => !a.startsWith("-"));
  // `git push [remote] [refspec…]`: the branch is the destination of the last refspec.
  const refspec = positional.length > 1 ? positional[positional.length - 1]! : "";
  const branch = refspec.replace(/^\+/, "").split(":").pop() ?? "";
  if (del) return { impactTier: "high_destructive", actionKey: "git.delete_remote_branch", target: branch.replace(/^:/, "") || "(unknown branch)" };
  if (force) return { impactTier: "high_destructive", actionKey: "git.force_push", target: branch || "(current branch)" };
  if (/^(main|master|trunk|production|prod|release.*)$/i.test(branch)) return { impactTier: "high_external", actionKey: "git.push_protected", target: branch };
  return undefined;
}

const outsideWorkspace = (path: string, cwd: string): boolean => {
  if (!path || path.startsWith("-")) return false;
  const expanded = path.startsWith("~") ? path : resolve(cwd, path);
  if (path.startsWith("~") || path === "/" || path === "/*") return true;
  const tmp = resolve(tmpdir());
  const inside = (root: string) => {
    const rel = relative(root, expanded);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  return !inside(cwd) && !inside(tmp) && !inside("/tmp");
};

function classifySegment(seg: string, cwd: string): HarnessImpact | undefined {
  const w = words(seg.replace(/^(sudo|env\s+\S+=\S+|time|nohup)\s+/, ""));
  const [cmd, sub, ...rest] = w;
  if (!cmd) return undefined;
  const lc = seg.toLowerCase();
  if (cmd === "git" && sub === "push") return gitPushImpact(rest);
  if (cmd === "gh") {
    if (sub === "pr" && rest[0] === "merge") return { impactTier: "high_external", actionKey: "github.merge_pr", target: rest[1] ?? "(current PR)" };
    if (sub === "repo" && rest[0] === "delete") return { impactTier: "high_destructive", actionKey: "github.delete_repo", target: rest[1] ?? "" };
    if ((sub === "pr" || sub === "issue") && ["comment", "create", "close", "review"].includes(rest[0] ?? "")) {
      return { impactTier: "high_external", actionKey: `github.${sub}_${rest[0]}`, target: rest[1] && !rest[1].startsWith("-") ? rest[1] : "(current repo)" };
    }
    if (sub === "release" && rest[0] === "create") return { impactTier: "high_external", actionKey: "github.release_create", target: rest[1] ?? "" };
  }
  if (cmd === "rm" && w.some((a) => /^-[a-z]*r/i.test(a) || a === "--recursive")) {
    const paths = w.slice(1).filter((a) => !a.startsWith("-"));
    const outside = paths.find((p) => outsideWorkspace(p, cwd));
    if (outside) return { impactTier: "high_destructive", actionKey: "fs.delete_outside_workspace", target: outside };
  }
  if (/\b(drop\s+(database|schema|table)|truncate\s+table)\b/i.test(seg)) {
    const m = /\bdrop\s+(?:database|schema|table)\s+(?:if\s+exists\s+)?([\w."`-]+)/i.exec(seg);
    return { impactTier: "high_destructive", actionKey: "db.drop", target: m?.[1]?.replace(/["`]/g, "") ?? "(database)" };
  }
  if (/^(dropdb)$/.test(cmd)) return { impactTier: "high_destructive", actionKey: "db.drop", target: rest.at(-1) ?? sub ?? "" };
  if (cmd === "terraform" && sub === "destroy") return { impactTier: "high_destructive", actionKey: "infra.destroy", target: "terraform" };
  if (cmd === "kubectl" && sub === "delete") return { impactTier: "high_destructive", actionKey: "infra.delete", target: rest.filter((a) => !a.startsWith("-")).join(" ") };
  if (cmd === "aws" && /\b(delete|terminate|remove|rb)\b/.test(rest.slice(0, 2).join(" "))) return { impactTier: "high_destructive", actionKey: "infra.delete", target: `${sub ?? ""} ${rest[0] ?? ""}`.trim() };
  if ((cmd === "npm" || cmd === "pnpm" || cmd === "yarn" || cmd === "bun") && sub === "publish") return { impactTier: "high_external", actionKey: "package.publish", target: cwd };
  if (cmd === "cargo" && sub === "publish") return { impactTier: "high_external", actionKey: "package.publish", target: cwd };
  if ((cmd === "vercel" && w.includes("--prod")) || (cmd === "fly" && sub === "deploy") || (cmd === "flyctl" && sub === "deploy")) {
    return { impactTier: "high_external", actionKey: "deploy.production", target: cmd };
  }
  if (cmd === "curl" || cmd === "wget" || cmd === "http" || cmd === "xh") {
    const mutating = /(^|\s)(-X|--request)\s*(POST|PUT|PATCH|DELETE)\b/i.test(seg) || /(^|\s)(-d|--data(-\w+)?|-F|--form|--post-data|--json)(\s|=)/.test(seg) || (cmd !== "curl" && cmd !== "wget" && /^(post|put|patch|delete)$/i.test(sub ?? ""));
    if (mutating) {
      const url = w.find((a) => /^https?:\/\//i.test(a)) ?? "";
      let host = url;
      try {
        host = url ? new URL(url).host : "";
      } catch {
        // keep the raw url
      }
      if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)) return { impactTier: "high_external", actionKey: "http.post", target: host || "(unknown host)" };
    }
  }
  if (cmd === "sendmail" || cmd === "mail" || cmd === "mutt") return { impactTier: "high_external", actionKey: "email.send", target: rest.find((a) => a.includes("@")) ?? sub ?? "" };
  if (lc.startsWith("shutdown") || lc.startsWith("reboot") || /^mkfs/.test(cmd) || (cmd === "dd" && /\bof=\/dev\//.test(seg))) {
    return { impactTier: "high_destructive", actionKey: "system.destroy", target: seg.slice(0, 120) };
  }
  return undefined;
}

const TIER_RANK: Record<ImpactTier, number> = { normal: 0, high_external: 1, high_destructive: 2 };

/** Impact of a shell command: the most severe of its segments. */
export function shellCommandImpact(command: string, cwd = process.cwd()): HarnessImpact {
  let worst: HarnessImpact | undefined;
  for (const seg of segments(command)) {
    const hit = classifySegment(seg, cwd);
    if (hit && (!worst || TIER_RANK[hit.impactTier] > TIER_RANK[worst.impactTier])) worst = hit;
  }
  return worst ?? NORMAL("shell.exec", command.slice(0, 200));
}

/**
 * Impact of a harness permission request (ACP `session/request_permission`, Codex approvals): shell
 * commands are parsed; deletes outside the workspace are destructive; ordinary reads / edits /
 * fetches inside the project are `normal` (run immediately, no model call).
 */
export function harnessImpact(kind: string, target: string, rawInput: unknown, cwd = process.cwd()): HarnessImpact {
  const r = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
  const raw = r.command ?? r.cmd;
  const command = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.map(String).join(" ") : undefined;
  const secret = credentialPath(`${target} ${command ?? ""}`.trim());
  if (secret) return { impactTier: "high_destructive", actionKey: "secrets.credential_access", target: secret };
  if (command !== undefined || kind === "execute") return shellCommandImpact(command ?? target, typeof r.cwd === "string" ? r.cwd : cwd);
  if (kind === "delete" && outsideWorkspace(target, cwd)) return { impactTier: "high_destructive", actionKey: "fs.delete_outside_workspace", target };
  return NORMAL(`fs.${kind || "other"}`, target);
}
