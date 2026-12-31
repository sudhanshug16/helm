/** Uploads to the Cloud folder against a pod that refuses names it has, as the real one does. */
import { beforeEach, expect, mock, test } from "bun:test";
import "./helpers/native-mocks";

const pod = { files: new Set<string>(), refusal: undefined as undefined | { status: number; error: string } };
mock.module("expo-file-system/legacy", () => ({
  FileSystemUploadType: { BINARY_CONTENT: 0, MULTIPART: 1 },
  uploadAsync: async (url: string) => {
    if (pod.refusal) return { status: pod.refusal.status, body: JSON.stringify({ error: pod.refusal.error }) };
    const path = new URL(url).searchParams.get("path")!;
    if (pod.files.has(path)) return { status: 409, body: JSON.stringify({ error: `${path} already exists`, exists: true }) };
    pod.files.add(path);
    return { status: 201, body: "{}" };
  },
}));
const { uploadToCloud } = await import("../lib/device-files");
const client = { transfer: <T,>(task: (settings: { url: string; token: string }) => Promise<T>) => task({ url: "https://pod.example", token: "t" }) };
const file = (name: string) => ({ uri: `file:///${name}`, name, mimeType: "text/plain" });
beforeEach(() => { pod.files.clear(); pod.refusal = undefined; });

test("a file the phone did not know of keeps its name, and the upload gets the next free one", async () => {
  pod.files = new Set(["trip/notes.txt", "trip/notes (2).txt"]);
  const taken = new Set<string>();
  await uploadToCloud(client, "trip", file("notes.txt"), taken);
  await uploadToCloud(client, "trip", file("notes.txt"), taken);
  await uploadToCloud(client, "", file("notes.txt"), new Set());
  expect([...pod.files]).toEqual(["trip/notes.txt", "trip/notes (2).txt", "trip/notes (3).txt", "trip/notes (4).txt", "notes.txt"]);
});

test("any other refusal ends the upload", async () => {
  pod.refusal = { status: 409, error: "The Cloud folder is not available" };
  await expect(uploadToCloud(client, "", file("a.txt"), new Set())).rejects.toThrow("The Cloud folder is not available");
});
