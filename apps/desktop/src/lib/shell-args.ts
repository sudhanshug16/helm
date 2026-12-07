/**
 * Split a command-line string into argv the way a POSIX shell would for plain
 * words: whitespace separates arguments, single quotes are literal, double
 * quotes allow `\"` / `\\` escapes, and a backslash outside quotes escapes the
 * next character. No expansion (globs, `$VAR`, `~`) ever happens.
 *
 *   splitArgs(`--cwd "/Users/me/My Project" -y`) → ["--cwd", "/Users/me/My Project", "-y"]
 */
export function splitArgs(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < input.length; i++) {
    const char = input[i]!;
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else current += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = undefined;
      else if (char === "\\" && (input[i + 1] === '"' || input[i + 1] === "\\")) current += input[++i];
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; started = true; continue; }
    if (char === "\\" && i + 1 < input.length) { current += input[++i]; started = true; continue; }
    if (/\s/.test(char)) {
      if (started) args.push(current);
      current = "";
      started = false;
      continue;
    }
    current += char;
    started = true;
  }
  if (quote) throw new Error(`Unclosed ${quote === '"' ? "double" : "single"} quote in arguments.`);
  if (started) args.push(current);
  return args;
}

/** Inverse of `splitArgs` for display: quote arguments that need it. */
export function joinArgs(args: readonly string[]): string {
  return args.map((arg) => {
    if (arg && !/[\s'"\\]/.test(arg)) return arg;
    return `"${arg.replace(/(["\\])/g, "\\$1")}"`;
  }).join(" ");
}
