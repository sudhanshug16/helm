/**
 * Playwright's `aria-ref`s live inside one connection. When the driver detaches from an idle tab and
 * reconnects, the page is the same but every ref the agent holds is unknown. `remapRefs` carries refs
 * from the agent's last snapshot over to a fresh one.
 *
 * A ref is carried over only when its element is certain: same line under the same ancestors, and
 * either unique in both snapshots or both snapshots equal. Look-alikes on a changed page are dropped,
 * so the caller reports a stale ref instead of acting on the wrong row.
 */
export function remapRefs(before: string, after: string): Map<string, string> {
  const a = refLines(before);
  const b = refLines(after);
  const map = new Map<string, string>();
  // The whole text, not only lines with refs: swapped rows can differ in plain text alone.
  if (stable(before) === stable(after)) {
    a.forEach((x, i) => map.set(x.ref, b[i]!.ref));
    return map;
  }
  const byKey = (lines: RefLine[]) => {
    const groups = new Map<string, RefLine[]>();
    for (const line of lines) groups.set(line.key, [...(groups.get(line.key) ?? []), line]);
    return groups;
  };
  const then = byKey(a);
  const now = byKey(b);
  for (const [key, [first, ...others]] of then) {
    const match = now.get(key);
    if (first && !others.length && match?.length === 1) map.set(first.ref, match[0]!.ref);
  }
  return map;
}

interface RefLine { ref: string; key: string }

const REF = /\[ref=([A-Za-z0-9_-]+)\]/;
/** Attributes that change with focus or hover, not with what the element is. */
const VOLATILE = /\s*\[(?:ref=[^\]]*|active|cursor=[^\]]*)\]/g;

const stable = (snapshot: string) => snapshot.replace(VOLATILE, "");

function refLines(snapshot: string): RefLine[] {
  const out: RefLine[] = [];
  const path: { indent: number; text: string }[] = [];
  for (const line of snapshot.split("\n")) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    while (path.length && path.at(-1)!.indent >= indent) path.pop();
    const text = line.trim().replace(VOLATILE, "");
    path.push({ indent, text });
    const ref = REF.exec(line)?.[1];
    if (ref) out.push({ ref, key: path.map((p) => p.text).join("\n") });
  }
  return out;
}
