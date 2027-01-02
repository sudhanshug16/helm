/** What the owner sees when the pod changes under a voice recording: the real task box and chat composer, with Android's native recorder faked. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { openScreen } from "./helpers/screen";
import { android, resetNative } from "./helpers/native-mocks";
import { useState, type ComponentType } from "react";
import { newId } from "@helm/protocol";
import { FakeSocket, healthFixture, installRpc, now } from "./helpers/fixtures";

// Loading the DOM is slow on a busy machine. Every wait below ends as soon as its condition holds.
setDefaultTimeout(30_000);

const { pod, dictation } = await import("../lib/helm");
const { DictationStrip, MicButton, useInlineDictation } = await import("../components/TaskPrimitives");
const { ThreadConversation, VoiceComposer } = await import("../components/chat");

const socket = globalThis.WebSocket;
let rpc: ReturnType<typeof installRpc>;
let screen: Awaited<ReturnType<typeof openScreen>> | undefined;
let reachable = true;

const waitFor = async (check: () => boolean, what: string) => {
  const deadline = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}. Screen: ${screen?.text()}`);
    await Bun.sleep(2);
  }
};
const shows = (text: string) => waitFor(() => screen!.text().includes(text), `“${text}”`);
const press = (label: string) => screen!.labelled(label)[0]!.press!();

beforeEach(async () => {
  resetNative();
  android.isSupported = true;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  reachable = false;
  rpc = installRpc({
    "system.health": () => healthFixture(),
    "dictation.transcribe": () => {
      if (!reachable) throw new Error("No speech engine");
      const text = "Buy milk";
      return { entry: { id: "d", status: "completed", rawText: text, text, provider: "groq", polished: true, durationMs: 1200, createdAt: now() }, text, rawText: text, provider: "groq", polished: true, latencyMs: 5 };
    },
  });
  dictation.start();
  await pod.addPod("https://laptop.example", "b", "laptop", false);
  await pod.addPod("https://desktop.example", "a", "desktop");
});
afterEach(async () => {
  await screen?.close();
  screen = undefined;
  await pod.forget();
  await pod.forget();
  dictation.stop();
  rpc.restore();
  globalThis.WebSocket = socket;
});

const TaskBox = () => {
  const [draft, setDraft] = useState("");
  const mic = useInlineDictation(setDraft);
  return <>{`Draft: ${draft}.`}<MicButton recording={mic.recording} onPress={() => void mic.toggle()} /><DictationStrip state={mic} /></>;
};
const Composer = () => {
  const [draft, setDraft] = useState("");
  return <>{`Draft: ${draft}.`}<VoiceComposer value={draft} onChangeText={setDraft} onSend={() => undefined} /></>;
};
const surfaces: [string, ComponentType, string][] = [["task box", TaskBox, "Stop dictation"], ["chat composer", Composer, "Stop recording"]];

for (const [name, Surface, stop] of surfaces) {
  test(`${name}: a failed recording names the new pod after a switch, and Retry fills the draft`, async () => {
    screen = await openScreen(<Surface />);
    await waitFor(() => screen!.labelled("Dictate").length === 1, "the mic");
    press("Dictate");
    await waitFor(() => screen!.labelled(stop).length === 1, "recording");
    press(stop);
    await shows("No speech engine");
    await pod.selectPod("https://laptop.example");
    await shows("Your recording is kept. Retry sends it to laptop.");
    reachable = true;
    press("Retry");
    await shows("Draft: Buy milk.");
    expect(screen.text()).not.toContain("Retry");
    const uploads = rpc.calls.filter((call) => call.method === "dictation.transcribe");
    expect(uploads.map((call) => new URL(call.url).host)).toEqual(["desktop.example", "laptop.example"]);
  });
}

test("a chat whose pod is away says that messages wait on the phone", async () => {
  screen = await openScreen(<ThreadConversation threadId={newId("thread")} />);
  await shows("Messages wait on this phone and are sent when Helm reconnects.");
});

test("a new chat cannot wait on the phone: it says so once, and the arrow is off", async () => {
  screen = await openScreen(<ThreadConversation onCreateThread={async () => newId("thread")} />);
  await shows("You can start a new chat when Helm reconnects. What you write stays here.");
  expect(screen.text()).not.toContain("are sent when Helm reconnects");
});
