import { posix } from "node:path";
import { parse, type PipelineNode, type Redirect, type Word, type WordPart } from "unbash";

const READ_ONLY = new Set(
  ("ls pwd cat head tail wc rg grep egrep fgrep stat file which whereis uname whoami id hostname date uptime df du free ps jq " +
    "sort uniq cut tr diff comm basename dirname realpath readlink echo printf true false test [ tree bat fd nl fold column").split(" "),
);
const GIT_READ_ONLY = new Set(
  "status log diff show rev-parse ls-files ls-tree cat-file describe shortlog blame merge-base rev-list name-rev for-each-ref grep".split(" "),
);
const FIND_WRITES = new Set("-exec -execdir -ok -okdir -delete -fprint -fprint0 -fprintf -fls -files0-from".split(" "));
const GH_READ_ONLY = new Set([
  "pr view", "pr list", "pr checks", "pr diff", "pr status", "issue view", "issue list", "issue status",
  "repo view", "repo list", "run view", "run list", "release view", "release list", "auth status",
]);
const SENSITIVE_PATH = /(?:^-[a-z]+|^|[\s/=:])(?:\.env(?:\.[^/\s]*)?|credentials\.json|\.ssh|id_rsa|id_ed25519|id_ecdsa|\.aws|\.kube|\.npmrc|\.netrc|\.pgpass|keychain|secrets\.json|auth\.json)(?=$|[\s/=:])|\/etc\/+shadow(?:$|[\s/])/i;

function touchesSensitivePath(arg: string): boolean {
  // The pattern also recognizes attached short-option paths such as grep -f.env.
  return SENSITIVE_PATH.test(arg) || SENSITIVE_PATH.test(posix.normalize(arg));
}

function isLiteral(part: WordPart): boolean {
  return part.type === "Literal" || part.type === "SingleQuoted" ||
    (part.type === "DoubleQuoted" && part.parts.every((child) => child.type === "Literal"));
}

function literal(word: Word | undefined): string | undefined {
  if (!word || word.parts?.some((part) => !isLiteral(part))) return undefined;
  return word.value;
}

function safeRedirect(redirect: Redirect): boolean {
  if (redirect.descriptor?.type !== "FileDescriptor" || redirect.descriptor.value !== 2) return false;
  const target = literal(redirect.target);
  return (redirect.operator === ">" && target === "/dev/null") ||
    (redirect.operator === ">&" && target === "1");
}

// Long options may accept unique prefixes in some CLIs.
function hasLongOption(args: readonly string[], ...blocked: string[]): boolean {
  return args.some((arg) => {
    const option = arg.split("=", 1)[0]!;
    return option.length > 2 && option.startsWith("--") && blocked.some((flag) => flag.startsWith(option));
  });
}

function safeGit([sub, ...args]: string[]): boolean {
  if (hasLongOption(args, "--config-env", "--exec-path", "--upload-pack", "--receive-pack", "--output",
    "--ext-diff", "--textconv", "--show-signature", "--open-files-in-pager", "--run", "--filters", "--write-tree")) return false;
  if (args.some((a) => a.startsWith("-c") && !a.startsWith("--"))) return false;
  switch (sub) {
    case "branch":
      return args.every((a) => (args.includes("--list") && !a.startsWith("-")) || /^(?:-a|-r|-v|-vv|--all|--remotes|--verbose|--list|--show-current|--(?:contains|merged|no-merged)(?:=[^-].*)?)$/.test(a));
    case "tag":
      return args.every((a) => ((args.includes("-l") || args.includes("--list")) && !a.startsWith("-")) || /^(?:-l|--list|--contains(?:=[^-].*)?)$/.test(a));
    case "remote":
      if (!args.length) return true;
      if (args[0] === "-v" || args[0] === "--verbose") return args.length === 1;
      return (args[0] === "show" || args[0] === "get-url") && args.slice(1).every((a) => !a.startsWith("-"));
    case "config":
      if (args[0] === "--list" || args[0] === "-l") return args.length === 1;
      return (args[0] === "--get" || args[0] === "--get-all") && args.length === 2 && !args[1]!.startsWith("-");
    case "reflog":
      return !args.length || args[0] === "show";
    default:
      return sub !== undefined && GIT_READ_ONLY.has(sub) &&
        !(sub === "grep" && args.some((a) => /^-[^-]*O/.test(a))) &&
        !(sub === "blame" && args.some((a) => a === "-S"));
  }
}

function safeGh([group, verb, ...args]: string[]): boolean {
  if (group === "api") {
    const flags = verb === undefined ? args : [verb, ...args];
    for (let i = 0; i < flags.length; i++) {
      const arg = flags[i]!;
      if (arg === "-X" || arg === "--method") {
        if (flags[++i] !== "GET") return false;
      } else if (arg !== "--method=GET" && arg !== "-XGET" &&
        (hasLongOption([arg], "--method", "--field", "--raw-field", "--input", "--cache", "--header", "--hostname") || /^-[^-]*[fFXH]/.test(arg))) {
        return false;
      }
    }
    return true;
  }
  const flags = group === "status" && verb !== undefined ? [verb, ...args] : args;
  return (group === "status" || GH_READ_ONLY.has(`${group} ${verb}`)) &&
    !hasLongOption(flags, "--web", "--show-token") && !flags.some((arg) => /^-[^-]*w/.test(arg));
}

function safeInvocation(name: string, args: string[]): boolean {
  switch (name) {
    case "find":
      return args.every((arg) => !FIND_WRITES.has(arg));
    case "sed":
      return args.length >= 2 && args[0] === "-n" && /^\d+(?:,\d+)?p$/.test(args[1]!) &&
        args.slice(2).every((arg) => arg === "-" || !arg.startsWith("-"));
    case "git": return safeGit(args);
    case "gh": return safeGh(args);
    case "date":
      return args.every((arg) => arg.startsWith("+") || ["-u", "--utc", "--universal", "-R", "--rfc-email"].includes(arg));
    case "hostname":
      return args.every((arg) => ["-s", "-f", "-d", "-i", "-I", "--short", "--fqdn", "--domain", "--ip-address", "--all-ip-addresses"].includes(arg));
    case "sort":
      return !hasLongOption(args, "--output", "--compress-program", "--temporary-directory") && !args.some((arg) => /^-[^-]*[oT]/.test(arg));
    case "rg":
      return !hasLongOption(args, "--pre", "--pre-glob", "--search-zip", "--hostname-bin") && !args.some((arg) => /^-[^-]*z/.test(arg));
    case "fd":
      return !hasLongOption(args, "--exec", "--exec-batch") && !args.some((arg) => /^-[^-]*[xX]/.test(arg));
    case "tree":
      return !hasLongOption(args, "--outfilename") && !args.some((arg) => /^-[^-]*o/.test(arg));
    case "file":
      return !hasLongOption(args, "--compile") && !args.some((arg) => /^-[^-]*C/.test(arg));
    case "bat":
      return !hasLongOption(args, "--pager", "--paging", "--config-file") && !args.includes("cache");
    case "printf":
      return !args.some((arg) => arg.startsWith("-v"));
    case "jq":
      return !hasLongOption(args, "--from-file") &&
        !args.some((arg) => /^-[^-]*[fL]/.test(arg) || /\b(?:env|include|import|modulemeta)\b/.test(arg));
    default:
      return READ_ONLY.has(name);
  }
}

function safeCommand(node: PipelineNode): boolean {
  if (node.type === "Pipeline") {
    return !node.prefixes.length && node.commands.length > 0 &&
      node.operators.every((op) => op === "|") && node.commands.every(safeCommand);
  }
  if (node.type !== "Command") return false;
  const name = literal(node.name);
  if (!name || !node.prefix.every((item) => item.type === "Redirect" && safeRedirect(item))) return false;
  const args: string[] = [];
  for (const item of node.suffix) {
    if (item.type === "Redirect" && safeRedirect(item)) continue;
    if (item.type !== "Word") return false;
    const arg = literal(item);
    if (arg === undefined || touchesSensitivePath(arg)) return false;
    args.push(arg);
  }
  return safeInvocation(name, args);
}

export function isSafeReadOnlyShellCommand(command: string): boolean {
  if (command.includes("\0")) return false;
  try {
    const script = parse(command);
    return script.type === "Script" && !script.errors?.length && !script.shebang && script.commands.length > 0 &&
      script.commands.every((stmt) => {
        if (stmt.type !== "Statement" || stmt.background) return false;
        const node = stmt.command;
        if (node.type !== "AndOr") return safeCommand(node);
        return node.commands.length > 0 && node.operators.every((op) => op === "&&" || op === "||") &&
          node.commands.every(safeCommand);
      });
  } catch {
    return false;
  }
}

export function extractShellCommand(tool: string, target: string, args: Record<string, unknown>): string | undefined {
  if (tool !== "acp.execute" && !tool.startsWith("shell.")) return undefined;
  if (typeof args.cwd === "string" && touchesSensitivePath(args.cwd)) return undefined;
  if ("cli" in args || "args" in args) {
    if (!tool.startsWith("shell.") || typeof args.cli !== "string" ||
      !Array.isArray(args.args) || !args.args.every((arg) => typeof arg === "string")) return undefined;
    // Preserve argv boundaries when representing a direct CLI invocation as shell source.
    return [args.cli, ...args.args].map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
  }
  const input = args.input && typeof args.input === "object" ? args.input as Record<string, unknown> : {};
  for (const source of [args, input]) {
    for (const key of ["command", "cmd"]) {
      if (key in source) return typeof source[key] === "string" ? source[key] : undefined;
    }
  }
  // A title or truncated preview is insufficient to identify the command.
  if ("input" in args || "title" in args) return undefined;
  return target.length < 500 ? target : undefined;
}
