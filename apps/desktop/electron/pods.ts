/**
 * `~/.helm/pods.json`: the pod list Desktop shares with helmd on this machine.
 *
 * helmd keeps it current (itself, paired peers, the mesh token). Desktop reads
 * it at launch so it can reach the mesh even while the local helmd is stopped,
 * and writes back its selection mode and hand-entered pods.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync, chmodSync } from "node:fs";
import { join } from "node:path";

const POD_CONFIG_FILE = "pods.json";

type Json = Record<string, unknown>;

/** `HELM_DATA_DIR`, else `~/.helm` (same rule as helmd's `resolveConfig`). */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.HELM_DATA_DIR) return env.HELM_DATA_DIR;
  const home = env.HOME || env.USERPROFILE;
  return home ? join(home, ".helm") : undefined;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const nonEmpty = (value: unknown) => (typeof value === "string" && value ? value : undefined);
const trimUrl = (url: string) => url.trim().replace(/\/+$/, "");

/** helmd's owner token (`credentials.json`), used to pair the embedded browser with a loopback helmd. */
export function readOwnerToken(dir = dataDir()): string | undefined {
  if (!dir) return undefined;
  const creds = readJson(join(dir, "credentials.json"));
  return isObject(creds) ? nonEmpty(creds.ownerToken) : undefined;
}

/**
 * pods.json, plus peers from `mesh-peers.json` and the mesh token from
 * `credentials.json`, so machines paired before pods.json existed still find
 * their pods. Missing or corrupt files read as empty.
 */
export function readConfig(dir: string): Json {
  const file = readJson(join(dir, POD_CONFIG_FILE));
  const config: Json = isObject(file) ? { ...file } : { version: 1, mode: "auto", pods: [] };
  config.version = 1;
  if (config.mode !== "auto" && config.mode !== "pinned") config.mode = "auto";
  if (!Array.isArray(config.pods)) config.pods = [];

  const creds = readJson(join(dir, "credentials.json"));
  const meshToken = isObject(creds) ? nonEmpty(creds.meshToken) : undefined;
  if (meshToken) config.meshToken = meshToken;

  const peersFile = readJson(join(dir, "mesh-peers.json"));
  const peers = isObject(peersFile) && Array.isArray(peersFile.peers) ? peersFile.peers : [];
  const pods = config.pods as unknown[];
  for (const peer of peers) {
    if (!isObject(peer)) continue;
    const raw = nonEmpty(peer.url);
    if (!raw) continue;
    const url = trimUrl(raw);
    if (!url.startsWith("http://") && !url.startsWith("https://")) continue;
    const podId = nonEmpty(peer.podId);
    const name = nonEmpty(peer.podName);
    const existing = pods.find((pod) => isObject(pod) && typeof pod.baseUrl === "string" && trimUrl(pod.baseUrl) === url);
    if (existing === undefined) {
      pods.push({ ...(podId && { podId }), name: name ?? "", baseUrl: url });
    } else if (isObject(existing)) {
      if (podId && !nonEmpty(existing.podId)) existing.podId = podId;
      if (name && !nonEmpty(existing.name)) existing.name = name;
    }
  }
  return config;
}

function createPrivateDir(dir: string) {
  try {
    if (statSync(dir).isDirectory()) return;
  } catch { /* missing */ }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Atomically replace pods.json (0600 on Unix, directory 0700 when created). */
export function writeConfig(dir: string, configJson: string): void {
  let value: unknown;
  try {
    value = JSON.parse(configJson);
  } catch (error) {
    throw new Error(`Invalid pod config: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isObject(value) || !Array.isArray(value.pods)) throw new Error("Invalid pod config: expected an object with a pods array.");
  try {
    createPrivateDir(dir);
  } catch (error) {
    throw new Error(`Could not create ${dir}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const target = join(dir, POD_CONFIG_FILE);
  const tmp = join(dir, `${POD_CONFIG_FILE}.${process.pid}.desktop.tmp`);
  try {
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(value, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (process.platform !== "win32") chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw new Error(`Could not save ${target}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function readSharedPodConfig(): Json {
  const dir = dataDir();
  return dir ? readConfig(dir) : { version: 1, mode: "auto", pods: [] };
}

export function writeSharedPodConfig(configJson: string): void {
  const dir = dataDir();
  if (!dir) throw new Error("Could not find the home directory for ~/.helm.");
  writeConfig(dir, configJson);
}
