import type { HelmDatabase } from "../db/database";
import { placeholders } from "../util/rows";

/**
 * Pluggable text embeddings. Vectors live in `memory_embeddings` as Float32
 * BLOBs and are compared with cosine similarity in plain TypeScript — no
 * native vector extension required. Swap in any provider (OpenAI, Voyage, a
 * local model server) by implementing `Embedder`.
 */
export interface Embedder {
  /** Stable model identifier; embeddings from different ids are never compared. */
  readonly id: string;
  readonly dims: number;
  embed(texts: readonly string[]): Promise<Float32Array[]> | Float32Array[];
}

const STOPWORDS = new Set(
  "a an and are as at be but by for from has have i in is it its of on or our so that the their this to was we were will with you your".split(
    " ",
  ),
);

/** Lowercased word tokens with stopwords removed and a light suffix stem. */
export function tokenize(text: string): string[] {
  const words = text.toLowerCase().normalize("NFKD").match(/[\p{L}\p{N}]+/gu) ?? [];
  const out: string[] = [];
  for (const w of words) {
    if (w.length < 2 || STOPWORDS.has(w)) continue;
    out.push(stem(w));
  }
  return out;
}

function stem(w: string): string {
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("es")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

/** 32-bit FNV-1a. */
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Deterministic local fallback: signed feature hashing of word unigrams,
 * bigrams, and character trigrams into a fixed-size L2-normalized vector.
 * Zero dependencies, fully offline, identical on every pod. It captures
 * lexical and sub-word overlap (typos, inflections), not deep semantics —
 * configure a model-backed `Embedder` for that.
 */
export class HashEmbedder implements Embedder {
  readonly id: string;

  constructor(readonly dims: number = 384) {
    this.id = `helm-hash-v1-${dims}`;
  }

  embed(texts: readonly string[]): Float32Array[] {
    return texts.map((t) => this.embedOne(t));
  }

  embedOne(text: string): Float32Array {
    const v = new Float32Array(this.dims);
    const toks = tokenize(text);
    const add = (feature: string, weight: number) => {
      const h = fnv1a(feature);
      const sign = h & 1 ? 1 : -1;
      const idx = (h >>> 1) % this.dims;
      v[idx] = (v[idx] ?? 0) + sign * weight;
    };
    for (let i = 0; i < toks.length; i++) {
      const tok = toks[i] as string;
      add(`w:${tok}`, 1);
      if (i + 1 < toks.length) add(`b:${tok}_${toks[i + 1]}`, 0.5);
      const padded = `#${tok}#`;
      for (let j = 0; j + 3 <= padded.length; j++) add(`c:${padded.slice(j, j + 3)}`, 0.5);
    }
    return l2normalize(v);
  }
}

export function l2normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += (v[i] as number) ** 2;
  const norm = Math.sqrt(sum);
  if (norm > 0) for (let i = 0; i < v.length; i++) v[i] = (v[i] as number) / norm;
  return v;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/** Float32 little-endian BLOB codec. */
export function vectorToBlob(v: Float32Array): Uint8Array {
  const out = new Uint8Array(v.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < v.length; i++) view.setFloat32(i * 4, v[i] as number, true);
  return out;
}

export function blobToVector(blob: Uint8Array): Float32Array {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const out = new Float32Array(Math.floor(blob.byteLength / 4));
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}

/**
 * Build a sanitized FTS5 MATCH expression: each token is double-quoted (so
 * user text can never inject FTS operators) and OR-ed, with prefix matching.
 */
export function ftsQuery(text: string): string | undefined {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = [...new Set(words.filter((w) => w.length >= 2 && !STOPWORDS.has(w)))];
  if (terms.length === 0) return undefined;
  return terms.map((t) => `"${t}"*`).join(" OR ");
}

/** Weights for hybrid ranking; normalized scores in [0,1] are combined linearly. */
export const RANK_WEIGHTS = { fts: 0.45, vector: 0.45, recency: 0.1 };
export const RECENCY_HALF_LIFE_DAYS = 30;
/** Vector-only candidates below this cosine similarity are ignored. */
export const MIN_VECTOR_SIMILARITY = 0.12;

/**
 * Cached vectors by candidate id; any candidate missing or stale (`hash`) for this embedder is embedded
 * in one batch and stored. `text` is only called for those.
 */
export async function ensureEmbeddings(
  db: HelmDatabase,
  embedder: Embedder,
  now: () => string,
  kind: "episode" | "fact" | "matter",
  candidates: { id: string; hash: string; text: () => string }[],
): Promise<Map<string, Float32Array>> {
  const vectors = new Map<string, Float32Array>();
  const cached = new Map<string, { vector: Uint8Array; text_hash: string }>();
  for (let i = 0; i < candidates.length; i += 500) {
    const chunk = candidates.slice(i, i + 500).map((c) => c.id);
    for (const r of db.all<{ entity_id: string; vector: Uint8Array; text_hash: string }>(
      `SELECT entity_id, vector, text_hash FROM memory_embeddings WHERE model = ? AND entity_id IN (${placeholders(chunk.length)})`,
      embedder.id,
      ...chunk,
    )) {
      cached.set(r.entity_id, r);
    }
  }
  const missing: typeof candidates = [];
  for (const c of candidates) {
    const hit = cached.get(c.id);
    if (hit?.text_hash === c.hash) vectors.set(c.id, blobToVector(hit.vector));
    else missing.push(c);
  }
  if (missing.length) {
    const embedded = await embedder.embed(missing.map((m) => m.text()));
    const updatedAt = now();
    db.tx(() => {
      missing.forEach((m, i) => {
        const v = embedded[i];
        if (!v) return;
        vectors.set(m.id, v);
        db.run(
          `INSERT INTO memory_embeddings (entity_id, kind, model, dims, vector, text_hash, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(entity_id, model) DO UPDATE SET vector = excluded.vector, dims = excluded.dims,
             text_hash = excluded.text_hash, updated_at = excluded.updated_at`,
          m.id,
          kind,
          embedder.id,
          v.length,
          vectorToBlob(v),
          m.hash,
          updatedAt,
        );
      });
    });
  }
  return vectors;
}
