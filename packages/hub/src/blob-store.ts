import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { S3Client } from "bun";

/**
 * Pluggable content-addressed blob storage for Helm Hub synced files & chat attachments.
 * - Uses Bun's native `S3Client` when `HELM_HUB_S3_BUCKET` is configured (virtually infinite,
 *   covered by AWS credits, never fills the Hub Lightsail SSD).
 * - Falls back to local disk (`<dataDir>/sync-blobs/<aa>/<sha256>`) for local dev/tests.
 */

export interface BlobReadResult {
  body: ConstructorParameters<typeof Response>[0];
  sizeBytes?: number;
}

export interface HubBlobStore {
  readonly kind: "s3" | "local";
  put(sha256: string, bytes: Uint8Array): Promise<void>;
  get(sha256: string): Promise<BlobReadResult | null>;
  delete(sha256: string): Promise<void>;
}

const busy = new Map<string, Promise<unknown>>();

/** One thing at a time per content, so that nobody deletes what somebody else is just storing. */
export async function withBlob<T>(sha256: string, run: () => Promise<T>): Promise<T> {
  const mine = (busy.get(sha256) ?? Promise.resolve()).then(run, run);
  busy.set(sha256, mine);
  try {
    return await mine;
  } finally {
    if (busy.get(sha256) === mine) busy.delete(sha256);
  }
}

/** Local filesystem content-addressed store under `<dataDir>/sync-blobs`. */
export class LocalBlobStore implements HubBlobStore {
  readonly kind = "local" as const;

  constructor(private readonly dataDir: string) {}

  private pathFor(sha256: string): string {
    return join(this.dataDir, "sync-blobs", sha256.slice(0, 2), sha256);
  }

  async put(sha256: string, bytes: Uint8Array): Promise<void> {
    const dest = this.pathFor(sha256);
    if (existsSync(dest)) return;
    const dir = join(this.dataDir, "sync-blobs", sha256.slice(0, 2));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tmp, bytes, { mode: 0o600 });
      renameSync(tmp, dest);
    } catch (err) {
      rmSync(tmp, { force: true });
      if (existsSync(dest)) return;
      throw err;
    }
  }

  async get(sha256: string): Promise<BlobReadResult | null> {
    const diskPath = this.pathFor(sha256);
    if (!existsSync(diskPath)) return null;
    const st = statSync(diskPath);
    return { body: Bun.file(diskPath), sizeBytes: st.size };
  }

  async delete(sha256: string): Promise<void> {
    rmSync(this.pathFor(sha256), { force: true });
  }
}

export interface S3BlobStoreOptions {
  bucket: string;
  region?: string;
  prefix?: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
}

/** S3-backed content-addressed store powered by Bun's built-in `S3Client`. */
export class S3BlobStore implements HubBlobStore {
  readonly kind = "s3" as const;
  private readonly client: S3Client;
  private readonly prefix: string;

  constructor(opts: S3BlobStoreOptions) {
    this.prefix = (opts.prefix ?? "helm-sync/blobs").replace(/^\/+|\/+$/g, "");
    this.client = new S3Client({
      bucket: opts.bucket,
      ...(opts.region ? { region: opts.region } : {}),
      ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
      ...(opts.accessKeyId ? { accessKeyId: opts.accessKeyId } : {}),
      ...(opts.secretAccessKey ? { secretAccessKey: opts.secretAccessKey } : {}),
      ...(opts.sessionToken ? { sessionToken: opts.sessionToken } : {}),
    });
  }

  private keyFor(sha256: string): string {
    return `${this.prefix}/${sha256.slice(0, 2)}/${sha256}`;
  }

  async put(sha256: string, bytes: Uint8Array): Promise<void> {
    const key = this.keyFor(sha256);
    if (await this.client.exists(key)) return;
    await this.client.write(key, bytes, { type: "application/octet-stream" });
  }

  async get(sha256: string): Promise<BlobReadResult | null> {
    const key = this.keyFor(sha256);
    const file = this.client.file(key);
    if (!(await file.exists())) return null;
    const bytes = new Uint8Array(await file.arrayBuffer());
    return { body: bytes, sizeBytes: bytes.byteLength };
  }

  async delete(sha256: string): Promise<void> {
    await this.client.delete(this.keyFor(sha256));
  }
}

/** Resolve S3 blob store from env (`HELM_HUB_S3_BUCKET`) or fall back to local disk. */
export function resolveBlobStore(dataDir: string, env: Record<string, string | undefined> = process.env): HubBlobStore {
  const bucket = env.HELM_HUB_S3_BUCKET?.trim();
  if (!bucket) return new LocalBlobStore(dataDir);
  return new S3BlobStore({
    bucket,
    region: env.HELM_HUB_S3_REGION?.trim() || env.AWS_REGION?.trim() || "us-east-1",
    prefix: env.HELM_HUB_S3_PREFIX?.trim() || "helm-sync/blobs",
    endpoint: env.HELM_HUB_S3_ENDPOINT?.trim() || undefined,
    accessKeyId: env.HELM_HUB_S3_ACCESS_KEY_ID?.trim() || env.AWS_ACCESS_KEY_ID?.trim() || undefined,
    secretAccessKey: env.HELM_HUB_S3_SECRET_ACCESS_KEY?.trim() || env.AWS_SECRET_ACCESS_KEY?.trim() || undefined,
    sessionToken: env.HELM_HUB_S3_SESSION_TOKEN?.trim() || env.AWS_SESSION_TOKEN?.trim() || undefined,
  });
}
