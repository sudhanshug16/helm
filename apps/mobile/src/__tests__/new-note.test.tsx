/** "New note" on the Cloud Files screen, against an older pod, whose upload replaces a file that is there. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { openScreen } from "./helpers/screen";
import { resetNative } from "./helpers/native-mocks";
import { createElement, type ComponentType } from "react";
import { FakeSocket, healthFixture, installRpc } from "./helpers/fixtures";

// Loading the DOM is slow on a busy machine. Every wait below ends as soon as its condition holds.
setDefaultTimeout(30_000);

const { pod } = await import("../lib/helm");
// By a computed path, as the other screen test does.
const path = "files";
const CloudFiles = (await import(`../../app/${path}.tsx`)).default as ComponentType;

const socket = globalThis.WebSocket;
let rpc: ReturnType<typeof installRpc>;
let screen: Awaited<ReturnType<typeof openScreen>>;
let files: Map<string, string>;
let listFails: boolean;

const waitFor = async (check: () => boolean, what: string) => {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}. Screen: ${screen.text()}`);
    await Bun.sleep(2);
  }
};
const shows = (text: string) => waitFor(() => screen.text().includes(text), `“${text}”`);

beforeEach(async () => {
  resetNative();
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  files = new Map();
  listFails = false;
  rpc = installRpc({ "system.health": () => healthFixture() });
  const answerRpc = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const at = url.searchParams.get("path") ?? "";
    if (url.pathname === "/api/files/list") {
      if (listFails) return Response.json({ error: "The folder cannot be read" }, { status: 400 });
      const inside = [...files.keys()].filter((file) => file.slice(0, Math.max(file.lastIndexOf("/"), 0)) === at);
      return Response.json({ entries: inside.map((file) => ({ name: file.split("/").at(-1), path: file, kind: "file", sizeBytes: 1, mtimeMs: 1 })) });
    }
    if (url.pathname === "/api/files/content" && init?.method === "PUT") {
      files.set(at, String(init.body));
      return Response.json({ ok: true }, { status: 201 });
    }
    return answerRpc(input, init);
  }) as typeof fetch;
  await pod.addPod("https://laptop.example", "token", "laptop");
  pod.start();
  screen = await openScreen(createElement(CloudFiles));
  await shows("No files in this folder yet");
});
afterEach(async () => {
  await screen.close();
  await pod.forget();
  pod.stop();
  rpc.restore();
  globalThis.WebSocket = socket;
});

async function newNote(name: string, content: string) {
  const field = (label: string) => screen.labelled(label)[0]!;
  screen.labelled("+ New note")[0]!.press!();
  await waitFor(() => screen.labelled("Content").length > 0, "the note's fields");
  field("File name").type!(name);
  field("Content").type!(content);
  await waitFor(() => field("File name").dataset.value === name && field("Content").dataset.value === content, "the typed note");
  screen.labelled("Upload")[0]!.press!();
}

// The list on screen is from before these files came.
for (const [there, typed] of [["todo.md", "todo.md"], ["todo.md", "Todo.md"], ["trip/todo.md", "trip/todo.md"], ["trip/todo.md", " /trip\\todo.md/ "]] as const) {
  test(`a new note named “${typed}” leaves ${there} as it is`, async () => {
    files.set(there, "my long list");
    await newNote(typed, "new");
    await shows("already exists");
    expect([...files]).toEqual([[there, "my long list"]]);
    expect(screen.labelled("Content")[0]!.dataset.value).toBe("new");
  });
}

test("nothing is sent when the folder cannot be read", async () => {
  listFails = true;
  await newNote("todo.md", "new");
  await shows("The folder cannot be read");
  expect(files.size).toBe(0);
});

test("a name that is free is saved", async () => {
  files.set("todo.md", "my long list");
  await newNote("trip/todo.md", "new");
  await waitFor(() => files.size === 2, "the upload");
  expect(files.get("trip/todo.md")).toBe("new");
  await waitFor(() => screen.labelled("Content").length === 0, "the sheet to close");
});
