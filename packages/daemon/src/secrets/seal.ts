import { createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from "node:crypto";

/**
 * What the owner fills in on one pod for a form of another one. Only the pod that asks can open it: neither the Hub nor a
 * pod that passes it on reads it. X25519 with a key for each message, then AES-256-GCM. `about` must be the same on both sides.
 */
const CONTEXT = "helm-secret-answer-v1";

const publicText = (key: KeyObject): string => key.export({ type: "spki", format: "der" }).toString("base64");
const publicKeyOf = (text: string): KeyObject => createPublicKey({ key: Buffer.from(text, "base64"), type: "spki", format: "der" });
const secretOf = (privateKey: KeyObject, publicKey: KeyObject, salt: Buffer): Buffer =>
  Buffer.from(hkdfSync("sha256", diffieHellman({ privateKey, publicKey }), salt, CONTEXT, 32));

export function sealAnswer(key: string, about: string, value: unknown): string {
  const once = generateKeyPairSync("x25519");
  const from = publicText(once.publicKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secretOf(once.privateKey, publicKeyOf(key), iv), iv).setAAD(Buffer.from(about));
  const box = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return [from, iv.toString("base64"), cipher.getAuthTag().toString("base64"), box.toString("base64")].join(".");
}

/** The keys of a pod that asks, for as long as its helmd runs. */
export class AnswerKeys {
  private readonly pair = generateKeyPairSync("x25519");
  readonly key = publicText(this.pair.publicKey);

  /** Throws when it was not sealed for this pod and `about`, without saying what was in it. */
  open(about: string, sealed: string): unknown {
    try {
      const [from = "", iv, tag, box] = sealed.split(".").map((part, i) => (i ? Buffer.from(part, "base64") : part)) as [string, Buffer, Buffer, Buffer];
      const decipher = createDecipheriv("aes-256-gcm", secretOf(this.pair.privateKey, publicKeyOf(from), iv), iv, { authTagLength: 16 }).setAAD(Buffer.from(about)).setAuthTag(tag);
      return JSON.parse(Buffer.concat([decipher.update(box), decipher.final()]).toString("utf8"));
    } catch {
      throw new Error("this answer was not sealed for this computer");
    }
  }
}
