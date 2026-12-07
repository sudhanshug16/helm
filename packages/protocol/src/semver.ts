const releasePattern = /^(?:v)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function parseSemver(version: string) {
  const match = releasePattern.exec(version);
  if (!match) return undefined;
  const pre = match[4]?.split(".") ?? [];
  if (pre.some((part) => /^0\d+$/.test(part))) return undefined;
  return { core: match.slice(1, 4).map(BigInt), pre };
}

function order<T extends string | bigint | number>(a: T, b: T): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) throw new Error(`Invalid semantic version: ${!left ? a : b}`);
  for (let i = 0; i < left.core.length; i++) {
    const result = order(left.core[i]!, right.core[i]!);
    if (result) return result;
  }
  if (!left.pre.length || !right.pre.length) return order(Number(!left.pre.length), Number(!right.pre.length));
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const l = left.pre[i]!;
    const r = right.pre[i]!;
    if (l === r) continue;
    const ln = /^\d+$/.test(l);
    const rn = /^\d+$/.test(r);
    if (ln && rn) return order(BigInt(l), BigInt(r));
    if (ln !== rn) return ln ? -1 : 1;
    return order(l, r);
  }
  return order(left.pre.length, right.pre.length);
}

export function isNewerVersion(candidate: string | undefined, current: string | undefined): boolean {
  return !!(candidate && current && parseSemver(candidate) && parseSemver(current) && compareSemver(candidate, current) > 0);
}
