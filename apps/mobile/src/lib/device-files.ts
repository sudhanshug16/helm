import AsyncStorage from "@react-native-async-storage/async-storage";
import { Attachment } from "@helm/protocol";
import { getDocumentAsync } from "expo-document-picker";
import { Directory, File, Paths } from "expo-file-system";
import { FileSystemUploadType, uploadAsync, type FileSystemUploadOptions } from "expo-file-system/legacy";
import { Platform, Share } from "react-native";
import { freeName } from "./file-names";
import type { LocalFile, OutboxFiles } from "./outbox";
import { PodRpcError, type PodClient } from "./pod-client";

type TransferPod = Pick<PodClient, "transfer">;
/** The most a pod takes per chat attachment. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** The folder on this phone that the owner chose for downloads. */
const SAVE_FOLDER_KEY = "helm.files.save_folder";
/** A browser build can only look. */
export const canUseFiles = Platform.OS !== "web";

/** Opens the system picker, for photos or for any file. Empty when the owner cancels. */
export async function pickFiles(kind: "photos" | "files"): Promise<LocalFile[]> {
  const picked = await getDocumentAsync({ type: kind === "photos" ? "image/*" : "*/*", multiple: true, copyToCacheDirectory: true });
  return (picked.assets ?? []).map(({ uri, name, mimeType, size }) => ({
    uri, name, mimeType: mimeType ?? "application/octet-stream", ...(size !== undefined && { sizeBytes: size }),
  }));
}

/** Streams a file from disk. A refusal is a `PodRpcError`, as for other requests: trying again would not help. */
async function upload(pod: TransferPod, path: string, file: LocalFile, options: Pick<FileSystemUploadOptions, "httpMethod"> & Partial<FileSystemUploadOptions>): Promise<unknown> {
  const { status, body } = await pod.transfer((settings) => uploadAsync(`${settings.url}${path}`, file.uri, {
    ...options, headers: { ...options.headers, Authorization: `Bearer ${settings.token}` },
  } as FileSystemUploadOptions));
  const answer: unknown = (() => { try { return JSON.parse(body); } catch { return undefined; } })();
  if (status >= 200 && status < 300) return answer;
  const { error, exists } = (answer ?? {}) as { error?: unknown; exists?: unknown };
  const text = typeof error === "string" ? error : `Upload failed (HTTP ${status})`;
  if (exists === true) throw new PodRpcError("conflict", text);
  throw status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429 ? new PodRpcError("bad_request", text) : new Error(text);
}

/**
 * Puts a file in a Cloud folder (`PUT /api/files/content`) under its own name, or a similar one that is free. `taken` are
 * the names known to be used, and gains this one. The pod refuses any other that exists, and the next is tried.
 */
export async function uploadToCloud(pod: TransferPod, dir: string, file: LocalFile, taken: Set<string>): Promise<void> {
  for (;;) {
    const name = freeName(file.name, taken);
    taken.add(name);
    try {
      await upload(pod, `/api/files/content?path=${encodeURIComponent(dir ? `${dir}/${name}` : name)}`, file, {
        httpMethod: "PUT", uploadType: FileSystemUploadType.BINARY_CONTENT, headers: { "Content-Type": "application/octet-stream" },
      });
      return;
    } catch (error) {
      if (!(error instanceof PodRpcError && error.code === "conflict")) throw error;
    }
  }
}

async function uploadAttachment(pod: TransferPod, file: LocalFile): Promise<Attachment> {
  const answer = await upload(pod, "/api/attachments/upload", file, {
    httpMethod: "POST", uploadType: FileSystemUploadType.MULTIPART, fieldName: "file", mimeType: file.mimeType,
    parameters: { name: file.name, mimeType: file.mimeType },
  });
  return Attachment.parse((answer as { attachment?: unknown } | undefined)?.attachment);
}

const outboxFolder = () => new Directory(Paths.document, "outbox");

/** Files of unsent messages, kept in the app's own storage. */
export const outboxFiles = (pod: TransferPod): OutboxFiles => ({
  keep(file) {
    const folder = outboxFolder();
    if (!folder.exists) folder.create({ intermediates: true });
    const kept = new File(folder, `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    new File(file.uri).copy(kept);
    return { ...file, uri: kept.uri };
  },
  discard(file) {
    const kept = new File(file.uri);
    if (kept.exists) kept.delete();
  },
  upload: (file) => uploadAttachment(pod, file),
});

/**
 * Downloads a pod's file and saves it on the phone: in the folder the owner picks the first time (Android), or through
 * the share sheet (iOS). Returns the folder's name, or undefined when the owner cancelled.
 */
export async function saveToPhone(pod: TransferPod, path: string, name: string, mimeType: string): Promise<string | undefined> {
  const folder = new Directory(Paths.cache, "downloads");
  if (!folder.exists) folder.create({ intermediates: true });
  const cached = await pod.transfer((settings) => File.downloadFileAsync(`${settings.url}${path}`, new File(folder, name.replace(/[\\/:*?"<>|]/g, "_") || "file"), {
    headers: { Authorization: `Bearer ${settings.token}` }, idempotent: true,
  }));
  try {
    if (Platform.OS !== "android") {
      const shared = await Share.share({ url: cached.uri });
      return shared.action === Share.dismissedAction ? undefined : "the chosen app";
    }
    const target = await saveFolder();
    if (!target) return undefined;
    target.createFile(name, mimeType).write(await cached.bytes());
    return decodeURIComponent(target.uri).split(/[:/]/).filter(Boolean).at(-1) || "the chosen folder";
  } finally {
    if (cached.exists) cached.delete();
  }
}

/** Android remembers the permission for a picked folder, so it asks once, or again when that folder is gone. */
async function saveFolder(): Promise<Directory | undefined> {
  const saved = await AsyncStorage.getItem(SAVE_FOLDER_KEY);
  if (saved) {
    const folder = new Directory(saved);
    if (folder.exists) return folder;
  }
  const picked = await Directory.pickDirectoryAsync().catch((error: unknown) => {
    if (/cancel/i.test(error instanceof Error ? error.message : "")) return undefined;
    throw error;
  });
  if (!picked) return undefined;
  await AsyncStorage.setItem(SAVE_FOLDER_KEY, picked.uri);
  return new Directory(picked.uri);
}
