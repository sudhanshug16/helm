import { HANDOFF_RESULT_AUTHOR_ID, RUN_INTERRUPTED_SUMMARY, waitingMessages, type AgentRun, type ThreadMessage } from "./agents";
import { isToolCallGoing, toolExitCode, toolLabel, type ToolCall } from "./common";

export type ToolFormatKind =
  | "read"
  | "edit"
  | "run"
  | "search"
  | "t3"
  | "task"
  | "slack"
  | "browser"
  | "generic";

export interface FormattedToolCall {
  verb: string;
  detail?: string;
  /** What the agent said the call is for (`toolLabel`). Says more than `verb` and `detail`. */
  label?: string;
  kind: ToolFormatKind;
}

const WRAPPER_KEYS = ["input", "Arguments", "arguments", "params", "payload", "patch"] as const;

const DETAIL_PRIORITY_KEYS = [
  "path",
  "filePath",
  "AbsolutePath",
  "TargetFile",
  "file",
  "command",
  "CommandLine",
  "cmd",
  "query",
  "Query",
  "pattern",
  "taskKey",
  "key",
  "task_id",
  "taskId",
  "title",
  "channel",
  "url",
  "prNumber",
  "threadId",
  "thread_id",
  "summary",
  "body",
  "text",
  "message",
] as const;

const COMMAND_KEYS = new Set(["command", "commandline", "cmd"]);

const PATH_KEYS = new Set(["path", "filepath", "absolutepath", "targetfile", "file"]);

const META_EXCLUDE_KEYS = new Set([
  "input",
  "arguments",
  "params",
  "payload",
  "patch",
  "toolname",
  "tool_name",
  "tool",
  "name",
  "server",
  "servername",
  "server_name",
]);

const MAX_DETAIL_LEN = 64;

type PlainRecord = Record<string, unknown>;

function isRecord(value: unknown): value is PlainRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParseJsonObject(value: string): PlainRecord | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function findKeyCaseInsensitive(obj: PlainRecord, key: string): unknown {
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(obj)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function scalarString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function isMcpWrapperName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    lower === "mcp_call" ||
    lower === "call_mcp_tool" ||
    lower === "tool_call" ||
    /^mcp[_-].*[_-]tool[_-]call$/.test(lower) ||
    /^mcp__.*__tool_call$/.test(lower)
  );
}

function serverHintFromWrapper(name: string): string | undefined {
  const doubleMatch = /^mcp__([^_]+)__/i.exec(name.trim());
  if (doubleMatch) return doubleMatch[1]!.toLowerCase();
  const toolCallMatch = /^mcp[_-]([a-z0-9-]+)[_-]tool[_-]call$/i.exec(name.trim());
  if (toolCallMatch) return toolCallMatch[1]!.toLowerCase();
  return undefined;
}

function looksLikeToolIdentifier(value: string): boolean {
  return /^[a-zA-Z0-9_.:/-]+$/.test(value.trim());
}

/** Normalize camelCase / dot.case / kebab-case / spaces to lowercase snake_case. */
function normalizeToolKey(name: string): string {
  return name
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s./-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase();
}

function extractTitleFromInputLine(inputLine: string): string | undefined {
  const match = /\btitle:\s*(?:MCP\s+Tool\s+)?([^,\n]+)/i.exec(inputLine);
  return match?.[1]?.trim() || undefined;
}

function unescapeJsonFragment(raw: string): string {
  return raw
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\")
    .replace(/\\n/g, " ")
    .replace(/\\t/g, " ")
    .trim();
}

function regexJsonField(text: string, keys: readonly string[]): { key: string; value: string } | undefined {
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const strRe = new RegExp(`"${escaped}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)+)"`, "i");
    const strMatch = strRe.exec(text);
    if (strMatch?.[1]) {
      const val = unescapeJsonFragment(strMatch[1]);
      if (val) return { key, value: val };
    }
    const numRe = new RegExp(`"${escaped}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)\\b`, "i");
    const numMatch = numRe.exec(text);
    if (numMatch?.[1]) return { key, value: numMatch[1] };
  }
  return undefined;
}

/** Parse plain `toolInputLine` format (`command: cat a.log, note: ...`) when values are non-JSON scalars. */
function parsePlainKeyValues(text: string): PlainRecord | undefined {
  if (!text.includes(":")) return undefined;
  const out: PlainRecord = {};
  const re = /(?:^|,\s*)([a-zA-Z_][a-zA-Z0-9_.-]*)\s*:\s*([^,]+?)(?=(?:,\s*[a-zA-Z_][a-zA-Z0-9_.-]*\s*:)|$)/g;
  let match: RegExpExecArray | null;
  let found = 0;
  while ((match = re.exec(text)) !== null) {
    const k = match[1]!.trim();
    const v = match[2]!.trim();
    if (!v || v.startsWith("{") || v.startsWith("[")) continue;
    out[k] = v;
    found += 1;
  }
  return found > 0 ? out : undefined;
}

function looksLikeJsonNoise(text: string): boolean {
  return /[{}[\]]|"\s*:|\bArguments\b|\bMCP\s+Tool\b/i.test(text);
}

/** Peel nested wrapper layers (`input`, `Arguments`, `arguments`, `params`, `payload`, `patch`), deepest first. */
function collectPeeledLayers(root: unknown, maxDepth = 6): PlainRecord[] {
  const layers: PlainRecord[] = [];
  const seen = new Set<object>();

  const walk = (node: unknown, depth: number) => {
    if (depth > maxDepth || node === null || node === undefined) return;
    let obj: PlainRecord | undefined;
    if (isRecord(node)) obj = node;
    else if (typeof node === "string") obj = tryParseJsonObject(node);
    if (!obj || seen.has(obj)) return;
    seen.add(obj);

    for (const key of WRAPPER_KEYS) {
      const child = findKeyCaseInsensitive(obj, key);
      if (child !== undefined && child !== null) walk(child, depth + 1);
    }
    layers.push(obj);
  };

  walk(root, 0);
  return layers;
}

function findInnerMcpTool(
  layers: readonly PlainRecord[],
  inputLine: string,
): { toolName?: string; server?: string } {
  let toolName: string | undefined;
  let server: string | undefined;

  for (const layer of layers) {
    if (!server) {
      for (const key of ["server", "serverName", "ServerName", "server_name"]) {
        const val = scalarString(findKeyCaseInsensitive(layer, key));
        if (val) {
          server = val.toLowerCase();
          break;
        }
      }
    }
    if (!toolName) {
      for (const key of ["ToolName", "toolName", "tool_name", "tool", "name"]) {
        const val = scalarString(findKeyCaseInsensitive(layer, key));
        if (val && !isMcpWrapperName(val)) {
          toolName = val;
          break;
        }
      }
    }
    if (toolName && server) break;
  }

  if (inputLine) {
    const jsonStart = inputLine.indexOf("{");
    const searchArea = jsonStart >= 0 ? inputLine.slice(jsonStart) : inputLine;
    if (!toolName) {
      const extracted = regexJsonField(searchArea, ["ToolName", "toolName", "tool_name", "tool", "name"]);
      if (extracted && !isMcpWrapperName(extracted.value)) toolName = extracted.value;
    }
    if (!toolName) {
      const plain = parsePlainKeyValues(inputLine);
      if (plain) {
        for (const key of ["ToolName", "toolName", "tool_name", "tool", "name"]) {
          const val = scalarString(findKeyCaseInsensitive(plain, key));
          if (val && !isMcpWrapperName(val)) {
            toolName = val;
            break;
          }
        }
      }
    }
    if (!server) {
      const extractedServer = regexJsonField(searchArea, ["server", "serverName", "ServerName", "server_name"]);
      if (extractedServer) server = extractedServer.value.toLowerCase();
    }
  }

  return { toolName, server };
}

function isFilePathLike(value: string): boolean {
  if (/^https?:\/\//i.test(value)) return false;
  return /^(\/|~\/|\.\.?\/|[A-Za-z]:[\\/])/.test(value) || (/[/\\]/.test(value) && !/\s/.test(value));
}

function shortenPath(raw: string): string {
  const normalized = raw.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length <= 3) return raw;
  const last3 = segments.slice(-3).join("/");
  if (last3.length <= 52) return last3;
  return segments.slice(-2).join("/");
}

/** A command from its program on: without the shell around it, a leading `cd`, and the folder of the program. */
function commandStart(raw: string): string {
  const shell = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh -l?c (['"])(.+)\1$/.exec(raw);
  const command = (shell ? shell[2]! : raw).replace(/^cd (?:"[^"]*"|'[^']*'|(?:\\.|[^\s\\;&|])+) && /, "");
  return command.replace(/^~?\/(?:(?:\\.|[^\s\\'"/;|&])+\/)*(?=[^\s/])/, "");
}

function formatDetailValue(raw: string, kind: "path" | "command" | "text"): string | undefined {
  const flat = raw.replace(/\s+/g, " ").trim();
  if (!flat) return undefined;
  const shortened = kind === "command" ? commandStart(flat) : kind === "path" || isFilePathLike(flat) ? shortenPath(flat) : flat;
  if (shortened.length <= MAX_DETAIL_LEN) return shortened;
  return `${shortened.slice(0, MAX_DETAIL_LEN - 1).trimEnd()}…`;
}

const detailKind = (key: string) => COMMAND_KEYS.has(key.toLowerCase()) ? "command" : PATH_KEYS.has(key.toLowerCase()) ? "path" : "text";

function extractDetail(
  layers: readonly PlainRecord[],
  inputLine: string,
  outerAcpTitleObj: PlainRecord | undefined,
  excludedToolNames: ReadonlySet<string>,
): string | undefined {
  // 1. Check priority keys across peeled object layers (innermost first).
  for (const layer of layers) {
    for (const key of DETAIL_PRIORITY_KEYS) {
      if (key === "title" && layer === outerAcpTitleObj) continue;
      const val = scalarString(findKeyCaseInsensitive(layer, key));
      if (!val) continue;
      if (looksLikeJsonNoise(val) && (val.startsWith("{") || val.startsWith("["))) continue;
      return formatDetailValue(val, detailKind(key));
    }
  }

  // 2. Fallback for clean flat scalar objects (e.g. `{ action: "click", selector: "#refund" }`) without wrapper/JSON noise.
  for (const layer of layers) {
    const entries: string[] = [];
    for (const [k, v] of Object.entries(layer)) {
      const lower = k.toLowerCase();
      if (META_EXCLUDE_KEYS.has(lower)) continue;
      if (lower === "title" && layer === outerAcpTitleObj) continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        const text = String(v).replace(/\s+/g, " ").trim();
        if (!text || (typeof v === "string" && (text.startsWith("{") || text.startsWith("[")))) continue;
        entries.push(`${k}: ${text}`);
      }
    }
    if (entries.length > 0) return formatDetailValue(entries.join(", "), "text");
  }

  // 3. Extract from omitted / truncated `inputLine` (or string `input`).
  if (inputLine) {
    const jsonStart = inputLine.indexOf("{");
    if (jsonStart >= 0) {
      const jsonPart = inputLine.slice(jsonStart);
      const parsed = tryParseJsonObject(jsonPart);
      if (parsed) {
        const innerLayers = collectPeeledLayers(parsed);
        const fromParsed = extractDetail(innerLayers, "", undefined, excludedToolNames);
        if (fromParsed) return fromParsed;
      }
      const match = regexJsonField(jsonPart, [...DETAIL_PRIORITY_KEYS, "name"]);
      if (match) {
        if (match.key.toLowerCase() === "name" && excludedToolNames.has(match.value.toLowerCase())) {
          return undefined;
        }
        return formatDetailValue(match.value, detailKind(match.key));
      }
      return undefined;
    }

    // Plain `key: val, key2: val2` from `toolInputLine` (e.g. `command: cat a.log, note: ...`).
    const plainKv = parsePlainKeyValues(inputLine);
    if (plainKv) {
      for (const key of DETAIL_PRIORITY_KEYS) {
        if (key === "title" && outerAcpTitleObj !== undefined) continue;
        const val = scalarString(findKeyCaseInsensitive(plainKv, key));
        if (!val || looksLikeJsonNoise(val)) continue;
        return formatDetailValue(val, detailKind(key));
      }
      if (!looksLikeJsonNoise(inputLine)) {
        const cleanEntries = Object.entries(plainKv)
          .filter(([k, v]) => {
            const lower = k.toLowerCase();
            if (META_EXCLUDE_KEYS.has(lower)) return false;
            if (lower === "title" && outerAcpTitleObj !== undefined) return false;
            return typeof v === "string" && !looksLikeJsonNoise(v);
          })
          .map(([k, v]) => `${k}: ${String(v)}`);
        if (cleanEntries.length > 0) return formatDetailValue(cleanEntries.join(", "), "text");
      }
      return undefined;
    }

    // Plain scalar string (e.g. `a.ts`, `bun test`, `TODO src/`). Never leak JSON fragments.
    if (!looksLikeJsonNoise(inputLine) && !(outerAcpTitleObj && inputLine.startsWith("title: "))) {
      return formatDetailValue(inputLine, "text");
    }
  }

  return undefined;
}

function stripPrefixes(name: string, serverHint?: string): { bare: string; server?: string } {
  let current = name.trim().replace(/^MCP\s+Tool\s+/i, "").trim();
  let server = serverHint;

  const doubleMcp = /^mcp__([^_]+)__(.+)$/i.exec(current);
  if (doubleMcp) {
    server = server ?? doubleMcp[1]!.toLowerCase();
    current = doubleMcp[2]!;
  } else {
    const lower = current.toLowerCase();
    if (lower !== "mcp_call" && lower !== "mcp_list_tools" && lower !== "mcp_list_servers") {
      const singleMcp = /^mcp_([a-z0-9-]+)_(.+)$/i.exec(current);
      if (singleMcp) {
        server = server ?? singleMcp[1]!.toLowerCase();
        current = singleMcp[2]!;
      }
    }
  }

  if (/^helm[_.]/i.test(current)) {
    current = current.replace(/^helm[_.]/i, "");
  }
  if (/^t3[_.]/i.test(current)) {
    server = server ?? "t3";
    current = current.replace(/^t3[_.]/i, "");
  }

  return { bare: current, server };
}

function humanizeFallback(raw: string): string {
  const words = raw
    .trim()
    .replace(/^acp[_.]/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!words) return "Ran tool";
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function classifyTool(
  bare: string,
  server: string | undefined,
  running: boolean,
): { verb: string; kind: ToolFormatKind } {
  const norm = normalizeToolKey(bare);
  const pick = (present: string, past: string, kind: ToolFormatKind) => ({ verb: running ? present : past, kind });

  // Unresolved MCP wrapper (e.g. truncated before inner ToolName appeared).
  if (isMcpWrapperName(norm)) {
    if (server && /t3/.test(server)) return pick("Calling T3", "Called T3", "t3");
    if (server && /slack/.test(server)) return pick("Calling Slack", "Called Slack", "slack");
    return pick("Calling tool", "Called tool", "generic");
  }

  if (norm === "mcp_list_tools" || norm === "list_tools") return pick("Listing tools", "Listed tools", "generic");
  if (norm === "mcp_list_servers" || norm === "list_servers") return pick("Listing servers", "Listed servers", "generic");

  // Slack tools (by tool prefix or MCP server name).
  if (norm.startsWith("slack_") || (server && /slack/.test(server))) {
    const action = norm.replace(/^slack_/, "");
    if (/^(post|send|reply|message|chat_post)/.test(action)) return pick("Posting to Slack", "Posted to Slack", "slack");
    if (/^(search|find)/.test(action)) return pick("Searching Slack", "Searched Slack", "slack");
    return pick("Reading Slack", "Read Slack", "slack");
  }

  // T3 / thread tools.
  if (
    norm === "thread_read" || norm === "thread_get" || norm === "thread_status" ||
    norm === "thread_inspect" || norm === "thread_list" ||
    (server && /t3/.test(server) && /^(read|get|status|inspect|list)$/.test(norm))
  ) {
    return pick("Checking T3 thread", "Checked T3 thread", "t3");
  }
  if (
    norm === "thread_send" || norm === "thread_reply" || norm === "thread_message" ||
    (server && /t3/.test(server) && /^(send|reply|message)$/.test(norm))
  ) {
    return pick("Messaging T3 thread", "Messaged T3 thread", "t3");
  }
  if (
    norm === "thread_create" || norm === "thread_launch" || norm === "thread_start" || norm === "delegate_task" ||
    (server && /t3/.test(server) && /^(create|launch|start|delegate)$/.test(norm))
  ) {
    return pick("Starting T3 thread", "Started T3 thread", "t3");
  }

  // Schedule tools.
  if (norm === "schedule_save" || norm === "trigger_save") return pick("Saving schedule", "Saved schedule", "task");
  if (norm === "schedule_list" || norm === "trigger_list") return pick("Listing schedules", "Listed schedules", "task");
  if (norm === "schedule_delete" || norm === "trigger_delete") return pick("Deleting schedule", "Deleted schedule", "task");
  if (norm === "schedule_run_now" || norm === "trigger_run_now") return pick("Starting schedule", "Started schedule", "task");

  // Task tools.
  if (norm === "task_comment" || norm === "task_post_result") return pick("Commenting on task", "Commented on task", "task");
  if (norm === "task_update" || norm === "task_move") return pick("Updating task", "Updated task", "task");
  if (norm === "task_create") return pick("Creating task", "Created task", "task");
  if (norm === "task_get") return pick("Checking task", "Checked task", "task");
  if (norm === "task_list") return pick("Listing tasks", "Listed tasks", "task");

  // Browser / tab tools.
  if (norm.startsWith("browser_") || norm.startsWith("tab_") || norm === "browser" || norm === "web_fetch" || norm === "fetch_url") {
    return pick("Browsing", "Checked page", "browser");
  }

  // File reading.
  if (
    norm === "read_file" || norm === "view_file" || norm === "view_file_outline" ||
    norm === "view_code_item" || norm === "read" || norm === "cat" ||
    norm === "open_file" || norm === "get_file" || norm === "list_dir" || norm === "list_files"
  ) {
    return pick("Reading", "Read", "read");
  }

  // File writing / editing.
  if (norm === "write_file" || norm === "write_to_file" || norm === "create_file") {
    return pick("Writing", "Wrote", "edit");
  }
  if (
    norm === "edit_file" || norm === "replace_file_content" || norm === "multi_replace_file_content" ||
    norm === "patch_file" || norm === "apply_patch" || norm === "edit" ||
    norm === "str_replace" || norm === "str_replace_editor" || norm === "update_file" || norm === "delete_file"
  ) {
    return pick("Editing", "Edited", "edit");
  }

  // Command / shell execution.
  if (
    norm === "bash" || norm === "run_command" || norm === "shell" || norm === "exec" ||
    norm === "execute" || norm === "command" || norm === "terminal" ||
    norm === "run_shell" || norm === "run_tests" || norm === "command_status" || norm === "send_command_input"
  ) {
    return pick("Running", "Ran", "run");
  }

  // Antigravity's own tools.
  if (norm === "manage_task") return pick("Checking background commands", "Checked background commands", "generic");
  if (norm === "update_steps") return pick("Updating the plan", "Updated the plan", "generic");

  // Search tools.
  if (
    norm === "grep_search" || norm === "grep" || norm === "find_by_name" || norm === "find_files" ||
    norm === "glob" || norm === "search_web" || norm === "web_search" || norm === "search" ||
    norm === "ripgrep" || norm === "codebase_search" || norm === "read_url_content"
  ) {
    return pick("Searching", "Searched", "search");
  }

  return { verb: humanizeFallback(bare), kind: "generic" };
}

/**
 * Unwrap ACP/MCP/Helm tool envelopes (both full `input` objects and truncated `inputLine` strings)
 * into a crisp human verb, clean scalar detail, and semantic icon kind.
 */
export function formatToolCall(
  call: Pick<ToolCall, "tool" | "input" | "inputLine" | "label" | "status" | "error">,
): FormattedToolCall {
  const running = call.status === "running";
  let toolName = call.tool.trim();
  let serverHint: string | undefined;
  const inputLine = call.inputLine?.trim() || (typeof call.input === "string" ? call.input.trim() : "");
  const rootObj = isRecord(call.input)
    ? call.input
    : typeof call.input === "string"
      ? tryParseJsonObject(call.input)
      : undefined;

  let outerAcpTitleObj: PlainRecord | undefined;
  let acpFallbackDetail: string | undefined;

  // 1. Unwrap `acp.*` envelopes via `input.title` or `inputLine` (`title: (?:MCP Tool )?([^,]+)`).
  if (/^acp\./i.test(toolName)) {
    const rawSubtool = toolName.slice(4);
    const objTitle = rootObj ? scalarString(findKeyCaseInsensitive(rootObj, "title")) : undefined;
    const rawTitle = objTitle ?? (inputLine ? extractTitleFromInputLine(inputLine) : undefined);

    if (rawTitle) {
      // Mark outer title so `MCP Tool ...` is never leaked as detail.
      outerAcpTitleObj = rootObj ?? {};
      const hadMcpPrefix = /^MCP\s+Tool\s+/i.test(rawTitle);
      // Antigravity titles its own tools `Run manage_task`.
      const cleanedTitle = rawTitle.replace(/^(?:MCP\s+Tool\s+|Run (?=[a-z]+_[a-z_]+$))/i, "").trim();
      // `ls` can name a tool or be the whole command. Tools have an underscore, a dot or a capital in their names.
      const isCommand = !hadMcpPrefix && rawSubtool === "execute" && classifyTool(cleanedTitle, undefined, running).kind === "generic"
        && (!/[_.A-Z]/.test(cleanedTitle) || commandOf(rootObj) === cleanedTitle);
      if (!isCommand && (hadMcpPrefix || looksLikeToolIdentifier(cleanedTitle))) {
        toolName = cleanedTitle;
      } else {
        // Descriptive title like "Read file" or "Run git status": check if it maps cleanly to a known tool.
        const asTool = classifyTool(cleanedTitle, undefined, running);
        if (asTool.kind !== "generic") {
          toolName = cleanedTitle;
        } else {
          toolName = rawSubtool || "exec";
          if (!looksLikeJsonNoise(cleanedTitle)) acpFallbackDetail = cleanedTitle;
        }
      }
    } else {
      toolName = rawSubtool || "exec";
    }
  }

  const layers = collectPeeledLayers(rootObj);

  // 2. Unwrap MCP dispatchers (`mcp_call`, `call_mcp_tool`, `mcp_t3-code_tool_call`, `tool_call`).
  for (let depth = 0; depth < 4 && isMcpWrapperName(toolName); depth += 1) {
    serverHint = serverHint ?? serverHintFromWrapper(toolName);
    const inner = findInnerMcpTool(layers, inputLine);
    if (inner.server) serverHint = inner.server;
    if (!inner.toolName || inner.toolName === toolName) break;
    toolName = inner.toolName;
  }

  // 3. Strip prefixes and map to human verb + semantic kind.
  const { bare, server } = stripPrefixes(toolName, serverHint);
  const { verb, kind } = classifyTool(bare, server, running);

  // 4. Extract clean scalar detail (never leaking raw JSON / Arguments envelopes).
  const excludedToolNames = new Set([toolName.toLowerCase(), bare.toLowerCase()]);
  const detail = /^(?:manage_task|update_steps)$/.test(normalizeToolKey(bare)) ? undefined :
    extractDetail(layers, inputLine, outerAcpTitleObj, excludedToolNames) ??
    (acpFallbackDetail ? formatDetailValue(kind === "generic" ? acpFallbackDetail : acpFallbackDetail.replace(TITLE_VERB, ""), kind === "run" ? "command" : "text") : undefined);
  const label = toolLabel(call);

  return { verb, ...(detail !== undefined && { detail }), ...(label !== undefined && { label }), kind };
}

/** The command a call runs, whatever its tool names the field. The title of an ACP call is its command too. */
function commandOf(input: unknown): string | undefined {
  return collectPeeledLayers(input).flatMap((layer) => [...COMMAND_KEYS, "title"].map((key) => scalarString(findKeyCaseInsensitive(layer, key)))).find(Boolean);
}

/** The verb an agent put in front of a call's title, which the row shows already. */
const TITLE_VERB = /^(?:(?:read|edit|write|run|search|view)(?:ing)?|file) (?=\S)/i;

/** A call in words: the agent's label, else what it does (`Running bun test`, `Read src/app.ts`). */
export function toolCallText(call: Pick<ToolCall, "tool" | "input" | "inputLine" | "label" | "status" | "error">): string {
  const { verb, detail, label, kind } = formatToolCall(call);
  return label ?? (detail ? `${verb} ${detail}` : kind === "run" && /^(Running|Ran)$/.test(verb) ? `${verb} a command` : verb);
}

/** A call in the fewest words, for a list of them: the agent's label, else the command or file. */
export function toolCallName(call: Pick<ToolCall, "tool" | "input" | "inputLine" | "label" | "status" | "error">): string {
  const { label, detail, verb } = formatToolCall(call);
  return label ?? detail ?? verb;
}

/** The commands among `calls` that still run. Only these go on in the background. */
export function runningCommands(calls: readonly ToolCall[]): ToolCall[] {
  return calls.filter((call) => call.status === "running" && formatToolCall(call).kind === "run");
}

const BACKGROUND_RECEIPT = /^Command running in background with ID:/i;

/** The newest line a command wrote, without colours, progress that was written over, or Claude's background receipt. */
export function lastOutputLine(call: Pick<ToolCall, "output" | "background">): string | undefined {
  if (call.background) return undefined;
  const text = isRecord(call.output) ? call.output.output : call.output;
  if (typeof text !== "string" || BACKGROUND_RECEIPT.test(text.trimStart())) return undefined;
  return text.slice(-2_000).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean).at(-1);
}

/** Whose message waits for the running turn of a chat: the owner's, or else the report of a background chat. */
export function whoWaits(
  runs: readonly Pick<AgentRun, "threadId" | "status" | "waiting">[],
  threadId: string,
  messages: readonly Pick<ThreadMessage, "id" | "authorType" | "authorId">[],
): "owner" | "report" | undefined {
  const ids = waitingMessages(runs, threadId);
  if (!ids.size) return undefined;
  const waiting = messages.filter((message) => ids.has(message.id));
  if (waiting.some((message) => message.authorType === "owner")) return "owner";
  return waiting.some((message) => message.authorType === "system" && message.authorId === HANDOFF_RESULT_AUTHOR_ID) ? "report" : undefined;
}

/** What that message waits for: the calls that interrupting the turn would end. */
export const callsInTheWay = (calls: readonly ToolCall[]): ToolCall[] => calls.filter((call) => isToolCallGoing(call) && !call.background);

/** The words of the row that says so, and of its button. */
export const WAITS_WORDS = {
  owner: { title: "Your message waits for", button: "Stop and send now", hint: "Stops what is running and sends your message" },
  report: { title: "Background report waits for", button: "Stop and run now", hint: "Stops what is running and handles the background report" },
} as const;

/** Says that a reply was cut short, by what, and which of its calls were cut off with it. Nothing for one that was not. */
function cutShortText(calls: readonly ToolCall[], run: Pick<AgentRun, "status" | "summary"> | undefined, byOwner: boolean): string | undefined {
  const names = calls.filter((call) => call.status === "stopped").map(toolCallName);
  if (run?.status !== "cancelled" && !names.length) return undefined;
  const why = run?.summary === RUN_INTERRUPTED_SUMMARY ? `Interrupted by ${byOwner ? "your next message" : "the next message"}.` : "Stopped before it was finished.";
  return names.length ? `${why} Stopped with it: ${names.join(", ")}.` : why;
}

/**
 * Notes to show under turns that were cut short, keyed by the id of each turn's last agent message.
 * `messages` must be oldest first.
 */
export function cutShortNotes(
  messages: readonly Pick<ThreadMessage, "id" | "authorType" | "runId" | "toolCalls">[],
  runs: readonly Pick<AgentRun, "id" | "status" | "summary">[],
): Map<string, string> {
  const byRun = new Map<string, { at: number; runId?: string; calls: ToolCall[] }>();
  messages.forEach((message, at) => {
    if (message.authorType !== "agent") return;
    const key = message.runId ?? message.id;
    byRun.set(key, { at, runId: message.runId, calls: [...byRun.get(key)?.calls ?? [], ...message.toolCalls] });
  });
  const runsById = new Map(runs.map((run) => [run.id as string, run]));
  return new Map([...byRun.values()].flatMap(({ at, runId, calls }) => {
    const text = cutShortText(calls, runId ? runsById.get(runId) : undefined, messages[at + 1]?.authorType === "owner");
    return text ? [[messages[at]!.id as string, text] as const] : [];
  }));
}

/** What a run does right now, in words: `3 commands running · Download model`. Nothing while no call runs. */
export function runningCallsText(calls: readonly ToolCall[]): { text: string; since?: string } | undefined {
  const running = calls.filter((call) => call.status === "running" || call.status === "pending");
  const commands = runningCommands(calls);
  const call = commands[0] ?? running.at(-1);
  if (!call) return undefined;
  const since = commands.flatMap((command) => command.startedAt ?? []).sort()[0];
  const text = commands.length > 1 ? `${commands.length} commands running · ${formatToolCall(call).label ?? formatToolCall(call).detail ?? "Command"}` : toolCallText(call);
  return { text, ...(since && { since }) };
}

/** Programs whose exit code 1 is an answer (nothing found, not equal), not an error. */
const ANSWERS_WITH_ONE = /^(?:grep|egrep|fgrep|rg|ag|diff|cmp|test|\[|\[\[|which|command|type|pgrep|git (?:diff|grep)|false)(?:\s|$)/;

/**
 * How a settled command ended when it was not simply "done": its exit code, and whether that code is an ordinary answer
 * of the last program it ran (code 1 gets the benefit of the doubt while the command is not loaded). `undefined` for
 * exit code 0 and for calls that are not commands.
 */
export function nonZeroExit(call: Pick<ToolCall, "input" | "omitted" | "output" | "exitCode" | "error" | "status">): { code: number; harmless: boolean } | undefined {
  if (call.status !== "succeeded" && call.status !== "failed") return undefined;
  const code = toolExitCode(call);
  if (!code) return undefined;
  const command = commandOf(call.input);
  const last = command && commandStart(command).split(/\|\||&&|[;|\n]/).map((part) => part.trim().replace(/^! /, "")).filter(Boolean).at(-1);
  return { code, harmless: code === 1 && (last ? ANSWERS_WITH_ONE.test(last) : !!call.omitted?.includes("input")) };
}
