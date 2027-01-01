/**
 * Static checks run before an automation is saved: a `Bun.Transpiler` pass that
 * rejects syntax errors, and heuristic lints that flag N+1 patterns
 * (`mcp.call` inside a loop or array iterator) and sandbox-forbidden globals.
 * Lints are warnings; only syntax errors block a save.
 */

export interface AutomationLintWarning {
  kind: "n_plus_one" | "forbidden_global" | "import";
  /** 1-based line in the source file. */
  line: number;
  message: string;
}

export interface AutomationLintResult {
  ok: boolean;
  errors: string[];
  warnings: AutomationLintWarning[];
}

export type AutomationLoader = "ts" | "tsx" | "js" | "jsx";

export function loaderFor(fileName: string): AutomationLoader | undefined {
  const ext = fileName.toLowerCase().split(".").pop();
  return ext === "ts" || ext === "tsx" || ext === "js" || ext === "jsx" ? ext : ext === "mts" || ext === "cts" ? "ts" : ext === "mjs" || ext === "cjs" ? "js" : undefined;
}

/** Replace comments and string/template contents with spaces so offsets and line numbers stay stable. */
export function maskCode(code: string): string {
  const out = code.split("");
  let i = 0;
  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < out.length; k++) if (out[k] !== "\n") out[k] = " ";
  };
  while (i < code.length) {
    const c = code[i];
    const n = code[i + 1];
    if (c === "/" && n === "/") {
      const end = code.indexOf("\n", i);
      const stop = end < 0 ? code.length : end;
      blank(i, stop);
      i = stop;
    } else if (c === "/" && n === "*") {
      const end = code.indexOf("*/", i + 2);
      const stop = end < 0 ? code.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < code.length && code[j] !== c) {
        if (code[j] === "\\") j++;
        else if (c !== "`" && code[j] === "\n") break;
        j++;
      }
      blank(i + 1, j);
      i = j + 1;
    } else {
      i++;
    }
  }
  return out.join("");
}

function lineAt(code: string, index: number): number {
  let line = 1;
  for (let k = 0; k < index && k < code.length; k++) if (code[k] === "\n") line++;
  return line;
}

/** Index just past the bracket matching the one at `open`, or -1. */
function matchBracket(code: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const close = pairs[code[open] as string];
  if (!close) return -1;
  const openCh = code[open] as string;
  let depth = 0;
  for (let k = open; k < code.length; k++) {
    if (code[k] === openCh) depth++;
    else if (code[k] === close) {
      depth--;
      if (depth === 0) return k + 1;
    }
  }
  return -1;
}

function skipSpace(code: string, from: number): number {
  let k = from;
  while (k < code.length && /\s/.test(code[k] as string)) k++;
  return k;
}

/** [start, end) ranges of loop bodies (for / while / do / array iterator callbacks). */
function loopBodies(masked: string): { start: number; end: number; label: string }[] {
  const out: { start: number; end: number; label: string }[] = [];
  const statement = /\b(for|while)\b(\s+await)?\s*\(/g;
  for (let m = statement.exec(masked); m; m = statement.exec(masked)) {
    const headerOpen = masked.indexOf("(", m.index + m[1]!.length);
    const headerEnd = matchBracket(masked, headerOpen);
    if (headerEnd < 0) continue;
    const bodyStart = skipSpace(masked, headerEnd);
    if (masked[bodyStart] === "{") {
      const end = matchBracket(masked, bodyStart);
      if (end > 0) out.push({ start: bodyStart, end, label: m[1]! });
    } else {
      const semi = masked.indexOf(";", bodyStart);
      out.push({ start: bodyStart, end: semi < 0 ? masked.length : semi, label: m[1]! });
    }
  }
  const doLoop = /\bdo\s*\{/g;
  for (let m = doLoop.exec(masked); m; m = doLoop.exec(masked)) {
    const open = masked.indexOf("{", m.index);
    const end = matchBracket(masked, open);
    if (end > 0) out.push({ start: open, end, label: "do/while" });
  }
  const iterator = /\.(map|forEach|flatMap|filter|reduce|some|every|find)\s*\(/g;
  for (let m = iterator.exec(masked); m; m = iterator.exec(masked)) {
    const open = masked.indexOf("(", m.index);
    const end = matchBracket(masked, open);
    if (end > 0) out.push({ start: open, end, label: `.${m[1]}` });
  }
  return out;
}

const MCP_CALL = /\bmcp\s*\.\s*(call|callRaw)\s*\(/g;
const FORBIDDEN: [RegExp, string][] = [
  [/\bprocess\s*\./g, "`process` is not available inside automations"],
  [/\bBun\s*\./g, "`Bun` is not available inside automations"],
  [/\brequire\s*\(/g, "`require` is not available inside automations"],
  [/(?<![.\w])fetch\s*\(/g, "`fetch` is not available inside automations; call an MCP tool via ctx.mcp.call instead"],
  [/\bglobalThis\b/g, "`globalThis` is shadowed inside automations"],
  [/\bctx\s*\.\s*emit\s*\(/g, "`ctx.emit` does not exist; return what was found, and the agent that runs the automation goes on with it"],
];

/** Find `mcp.call` sites inside loops (N+1) — line numbers are deduped. */
export function findNPlusOneCalls(code: string): AutomationLintWarning[] {
  const masked = maskCode(code);
  const bodies = loopBodies(masked);
  const seen = new Set<number>();
  const out: AutomationLintWarning[] = [];
  for (let m = MCP_CALL.exec(masked); m; m = MCP_CALL.exec(masked)) {
    const loop = bodies.find((b) => m!.index > b.start && m!.index < b.end);
    if (!loop) continue;
    const line = lineAt(code, m.index);
    if (seen.has(line)) continue;
    seen.add(line);
    out.push({
      kind: "n_plus_one",
      line,
      message: `mcp.${m[1]} inside a ${loop.label} loop (line ${line}) looks like an N+1 pattern; prefer one batch/aggregate MCP tool call, or file a missing_capability issue with helm_report_issue if the backend has no batch tool.`,
    });
  }
  return out;
}

/** Transpile (syntax check) + static lints. `fileName` picks the loader (`index.ts` by default). */
export function lintAutomationCode(code: string, fileName = "index.ts"): AutomationLintResult {
  const loader = loaderFor(fileName) ?? "ts";
  const errors: string[] = [];
  try {
    new Bun.Transpiler({ loader }).transformSync(code);
  } catch (e) {
    errors.push(`${fileName}: ${formatTranspileError(e)}`);
  }
  const warnings: AutomationLintWarning[] = [...findNPlusOneCalls(code)];
  const masked = maskCode(code);
  for (const [re, message] of FORBIDDEN) {
    const m = re.exec(masked);
    if (m) warnings.push({ kind: "forbidden_global", line: lineAt(code, m.index), message });
  }
  const imp = /^\s*import\s+(?!type\b)[^;]*\bfrom\s/m.exec(masked) ?? /^\s*import\s*\(/m.exec(masked);
  if (imp) warnings.push({ kind: "import", line: lineAt(code, imp.index), message: "imports are not supported inside automations; use ctx.mcp / ctx.kv instead" });
  return { ok: errors.length === 0, errors, warnings: warnings.sort((a, b) => a.line - b.line) };
}

export function formatTranspileError(e: unknown): string {
  type Pos = { line?: number; column?: number } | null | undefined;
  const err = e as { message?: string; position?: Pos; errors?: { message?: string; position?: Pos }[] };
  const first = err?.errors?.[0] ?? err;
  const pos = first?.position?.line ? ` (line ${first.position.line}${first.position.column !== undefined ? `:${first.position.column}` : ""})` : "";
  return `${first?.message ?? err?.message ?? String(e)}${pos}`;
}
