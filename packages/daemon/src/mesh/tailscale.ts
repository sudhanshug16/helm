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

/** First IPv4 printed by `tailscale ip -4`, or undefined when the CLI is absent / Tailscale is stopped. */
export async function tailscaleCliIpv4(timeoutMs = 3000): Promise<string | undefined> {
  const bin = Bun.which("tailscale");
  if (!bin) return undefined;
  try {
    const proc = Bun.spawn([bin, "ip", "-4"], { stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const text = await new Response(proc.stdout as ReadableStream).text();
    clearTimeout(timer);
    if ((await proc.exited) !== 0) return undefined;
    return text
      .split(/\s+/)
      .map((l) => l.trim())
      .find((l) => IPV4.test(l));
  } catch {
    return undefined;
  }
}

export interface DetectTailscaleOptions {
  /** Interface table (defaults to `os.networkInterfaces()`). */
  interfaces?: () => InterfaceMap;
  /** Fallback when no interface matches (defaults to `tailscale ip -4`). */
  cli?: (timeoutMs: number) => Promise<string | undefined>;
  timeoutMs?: number;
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
  return (opts.cli ?? tailscaleCliIpv4)(opts.timeoutMs ?? 3000);
}
