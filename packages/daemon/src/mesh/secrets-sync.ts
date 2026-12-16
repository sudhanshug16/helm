import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { SecretStore, SecretSyncState } from "../secrets";

/**
 * Encrypted pod-secret exchange between mesh peers (`POST /api/mesh/secrets`).
 *
 * Secret values never enter the op log, `core.settings` or any RPC: peers swap
 * their full LWW state directly, inside the HMAC-signed mesh channel, as an
 * AES-256-GCM envelope keyed from the shared mesh token. A peer that does not
 * know the endpoint (older helmd) answers 404 and is skipped.
 */

export const MESH_SECRETS_PATH = "/api/mesh/secrets";
const KEY_CONTEXT = "helm-mesh-secrets-v1:";

export const EncryptedSecretsEnvelope = z.object({
  v: z.literal(1),
  iv: z.string().min(1),
  tag: z.string().min(1),
  ciphertext: z.string(),
});
export type EncryptedSecretsEnvelope = z.infer<typeof EncryptedSecretsEnvelope>;

/** Request / response body of `POST /api/mesh/secrets`. */
export const MeshSecretsBody = z.object({ encrypted: EncryptedSecretsEnvelope });

function deriveKey(meshToken: string): Buffer {
  if (!meshToken) throw new Error("mesh token required for secret sync");
  return createHash("sha256").update(KEY_CONTEXT + meshToken).digest();
}

export function encryptSecretsPayload(meshToken: string, state: SecretSyncState): EncryptedSecretsEnvelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(meshToken), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(state), "utf8"), cipher.final()]);
  return { v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") };
}

/** Decrypt and authenticate an envelope. Throws on tampering, a wrong mesh token or a malformed payload. */
export function decryptSecretsPayload(meshToken: string, envelope: unknown): SecretSyncState {
  const parsed = EncryptedSecretsEnvelope.parse(envelope);
  const iv = Buffer.from(parsed.iv, "base64");
  const tag = Buffer.from(parsed.tag, "base64");
  if (iv.length !== 12 || tag.length !== 16) throw new Error("invalid secrets envelope");
  const decipher = createDecipheriv("aes-256-gcm", deriveKey(meshToken), iv);
  decipher.setAuthTag(tag);
  let plain: string;
  try {
    plain = Buffer.concat([decipher.update(Buffer.from(parsed.ciphertext, "base64")), decipher.final()]).toString("utf8");
  } catch {
    // Never echo the payload: just say it failed authentication.
    throw new Error("secrets envelope failed authentication");
  }
  const state = JSON.parse(plain) as unknown;
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("invalid secrets payload");
  return state as SecretSyncState;
}

/**
 * Server side of the exchange: merge the peer's state, reply with ours
 * (post-merge) so both sides converge in one round trip.
 */
export function handleMeshSecrets(store: SecretStore, meshToken: string, body: unknown): { encrypted: EncryptedSecretsEnvelope; applied: number; deleted: number } {
  const parsed = MeshSecretsBody.parse(body);
  const merged = store.mergeSyncState(decryptSecretsPayload(meshToken, parsed.encrypted));
  return { encrypted: encryptSecretsPayload(meshToken, store.exportSyncState()), ...merged };
}
