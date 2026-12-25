/** Helpers for mapping SQLite rows to protocol objects. */

export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (text === null || text === undefined || text === "") return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export const toJson = (value: unknown): string => JSON.stringify(value ?? null);

export const bool = (v: number | boolean | null | undefined): boolean => v === true || v === 1;
export const int01 = (v: boolean | undefined | null): number => (v ? 1 : 0);

/** `null` → `undefined`, so optional protocol fields are omitted rather than null. */
export const opt = <T>(v: T | null | undefined): T | undefined => (v === null || v === undefined ? undefined : v);

/** Drop keys whose value is `undefined` (keeps protocol objects free of explicit undefineds). */
export function compact<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as T;
}

/** Opaque offset cursors for paged list methods. */
export function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  const n = Number.parseInt(Buffer.from(cursor, "base64url").toString("utf8").replace(/^o:/, ""), 10);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

export function encodeCursor(offset: number): string {
  return Buffer.from(`o:${offset}`, "utf8").toString("base64url");
}

/** Fetch `limit + 1` rows, then call this to build `{ items, nextCursor }`. */
export function pageResult<T>(rows: T[], limit: number, offset: number): { items: T[]; nextCursor?: string } {
  if (rows.length > limit) return { items: rows.slice(0, limit), nextCursor: encodeCursor(offset + limit) };
  return { items: rows };
}

export const placeholders = (n: number): string => Array.from({ length: n }, () => "?").join(", ");

/** Escape text so `LIKE ? ESCAPE '\'` treats `%`, `_` and `\` in it as ordinary characters. */
export const likeEscape = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`);
