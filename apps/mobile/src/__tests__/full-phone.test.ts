/** A phone without room for chats still shows the one that is open. */
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { openScreen } from "./helpers/screen";
import { resetNative } from "./helpers/native-mocks";
import { createElement } from "react";
import { newId, type ThreadId } from "@helm/protocol";
import { FakeSocket, healthFixture, installRpc, messageFixture } from "./helpers/fixtures";

// Loading the DOM is slow on a busy machine. The wait below ends as soon as its condition holds.
setDefaultTimeout(30_000);

const { ThreadConversation } = await import("../components/ThreadConversation");
const { chats, pod } = await import("../lib/helm");

const socket = globalThis.WebSocket;
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

test("a chat is shown when the phone is too full to keep it, and nobody is told that something went wrong", async () => {
  resetNative();
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  const threadId = newId("thread") as ThreadId;
  const rpc = installRpc({
    "system.health": () => healthFixture(),
    "threads.messages": () => ({ items: [messageFixture({ threadId, content: "The report is ready" })] }),
    "threads.markRead": () => ({ ok: true }),
    "mesh.pods.list": () => ({ pods: [] }),
  });
  const save = spyOn(chats, "save").mockImplementation(() => { throw new Error("database or disk is full"); });
  cleanups.push(() => { globalThis.WebSocket = socket; rpc.restore(); save.mockRestore(); }, () => pod.forget());
  await pod.addPod("https://helm.example", "token");
  cleanups.push(() => pod.stop());
  pod.start();
  const screen = await openScreen(createElement(ThreadConversation, { threadId }));
  cleanups.push(() => screen.close());
  for (const until = Date.now() + 20_000; !screen.text().includes("The report is ready"); await Bun.sleep(5)) {
    if (Date.now() > until) throw new Error(`The chat is not shown: ${screen.text()}`);
  }
  expect(save).toHaveBeenCalled();
  expect(screen.text()).not.toContain("went wrong");
});
