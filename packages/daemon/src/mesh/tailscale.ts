import { networkInterfaces } from "node:os";

type InterfaceMap = ReturnType<typeof networkInterfaces>;

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** True for an address in Tailscale's CGNAT range, `100.64.0.0/10`. */
export function isTailscaleIpv4(ip: string): boolean {
  const m = IPV4.exec(ip);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  if (octets.some((o) => o > 255)) return false;
  return octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127;
}

/** Tailscale's interface names: `tailscale0` (Linux), `utun*` (macOS), `Tailscale` (Windows). */
const TAILSCALE_IFACE = /^(tailscale|utun)/i;

/**
 * Pick this machine's Tailscale IPv4 from `os.networkInterfaces()`: any
 * non-internal IPv4 in `100.64.0.0/10`, preferring one on a `tailscale*` /
 * `utun*` interface when several match.
 */
export function pickTailscaleIpv4(interfaces: InterfaceMap): string | undefined {
  const candidates: { name: string; address: string }[] = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    for (const a of addrs ?? []) {
      // Node reported `family` as a number (4) in some versions.
      const v4 = a.family === "IPv4" || (a.family as unknown) === 4;
      if (v4 && !a.internal && isTailscaleIpv4(a.address)) candidates.push({ name, address: a.address });
    }
  }
  return (candidates.find((c) => TAILSCALE_IFACE.test(c.name)) ?? candidates[0])?.address;
}

/** A test never reaches the Tailscale of the person at this computer: it names a program of its own or gets no answer. */
const tailscaleProgram = () => (process.env.NODE_ENV === "test" ? undefined : (Bun.which("tailscale") ?? undefined));

/**
 * What the `tailscale` program prints, or undefined when it is absent, fails or takes too long. The only place that runs it.
 *
 * On macOS that program is the Tailscale app itself. Without `TAILSCALE_BE_CLI` it guesses from TERM and SHLVL whether
 * somebody typed a command, and started by helmd it can open as the app, which may take the VPN down.
 */
export async function askTailscale(args: string[], timeoutMs: number, program = tailscaleProgram()): Promise<string | undefined> {
  if (!program) return undefined;
  try {
    const proc = Bun.spawn([program, ...args], { stdout: "pipe", stderr: "ignore", env: { ...process.env, TAILSCALE_BE_CLI: "1" } });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const text = await new Response(proc.stdout as ReadableStream).text();
    clearTimeout(timer);
    return (await proc.exited) === 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

/** First IPv4 printed by `tailscale ip -4`, or undefined when the CLI is absent / Tailscale is stopped. */
export async function tailscaleCliIpv4(program?: string): Promise<string | undefined> {
  return (await askTailscale(["ip", "-4"], 3000, program))?.split(/\s+/).find((l) => IPV4.test(l));
}

export interface DetectTailscaleOptions {
  /** Interface table (defaults to `os.networkInterfaces()`). */
  interfaces?: () => InterfaceMap;
  /** Fallback when no interface matches (defaults to `tailscale ip -4`). */
  cli?: () => Promise<string | undefined>;
}

/**
 * This machine's Tailscale IPv4: the network interfaces first (instant, no
 * subprocess), then `tailscale ip -4`. Undefined when Tailscale isn't up.
 */
export async function detectTailscaleIpv4(opts: DetectTailscaleOptions = {}): Promise<string | undefined> {
  let fromInterfaces: string | undefined;
  try {
    fromInterfaces = pickTailscaleIpv4((opts.interfaces ?? networkInterfaces)());
  } catch {
    fromInterfaces = undefined;
  }
  if (fromInterfaces) return fromInterfaces;
  return (opts.cli ?? (() => tailscaleCliIpv4()))();
}
