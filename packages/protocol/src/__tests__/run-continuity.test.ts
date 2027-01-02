import { expect, test } from "bun:test";
import { checkpointAfter, mergeCheckpoint, newId, pickPod, RUN_CHECKING_TEXT, runMovedText, RunPlacement, runWaitingForComputer, runWaitingText, type PodId, type RunCheckpoint } from "../index";

test("only what changed travels, and it is the same checkpoint again on the other side", () => {
  const text = (id: string, rev: number, words: string) => ({ kind: "text" as const, id, rev, messageId: newId("message") as never, text: words });
  const first: RunCheckpoint = {
    runId: newId("run") as RunCheckpoint["runId"], threadId: newId("thread") as RunCheckpoint["threadId"],
    podId: newId("pod") as PodId, epoch: 1, rev: 2, base: 0, after: 0, steps: [text("a", 1, "one"), text("b", 2, "two")],
  };
  const later = { ...first, rev: 4, steps: [first.steps[0]!, { ...first.steps[1]!, rev: 3, text: "two and more" } as never, text("c", 4, "three")] };
  const news = checkpointAfter(later, 2);
  expect(news.steps.map((s) => s.id)).toEqual(["b", "c"]);
  expect(mergeCheckpoint(first, news)).toEqual(later);
  // Something in between is missing, or steps were left out since: all of it again.
  expect(mergeCheckpoint({ ...first, rev: 1 }, news)).toBeUndefined();
  expect(checkpointAfter({ ...later, base: 3 }, 2)).toEqual({ ...later, base: 3 });
});

test("every pod picks the same one: the owner's order first, then by id", () => {
  const online = ["pod_b", "pod_a"];
  expect(pickPod(RunPlacement.parse({}), online, "pod_b")).toBe("pod_b");
  expect(pickPod(RunPlacement.parse({}), online)).toBe("pod_a");
  const placement: RunPlacement = { order: ["pod_x" as PodId, "pod_b" as PodId], off: [] };
  expect(pickPod(placement, online)).toBe("pod_b");
  expect(pickPod({ ...placement, off: ["pod_b" as PodId] }, online, "pod_b")).toBe("pod_a");
  expect(pickPod({ ...placement, off: online as PodId[] }, online)).toBeUndefined();
  expect(pickPod(RunPlacement.parse({}), [])).toBeUndefined();
});

test("a computer that is always on comes after the owner's order and before the rest", () => {
  const online = ["pod_b", "pod_a", "pod_d", "pod_c"];
  const pick = (order: string[], here?: string, off: string[] = []) => pickPod({ order, off } as RunPlacement, online, here, ["pod_d", "pod_c"]);
  expect(pick(["here"])).toBe("pod_c"); // nobody is here: a trigger, or the phone
  expect(pick(["here"], "pod_b")).toBe("pod_b");
  expect(pick(["pod_x", "pod_a"])).toBe("pod_a");
  expect(pick(["here"], undefined, ["pod_c"])).toBe("pod_d");
  expect(pick(["here"], undefined, ["pod_c", "pod_d"])).toBe("pod_a");
});

test("shared wording for held, waiting, and moved runs stays true for sleep, quit, and lost network", () => {
  expect(RUN_CHECKING_TEXT).toBe("Waiting for Helm Hub…");
  expect(runWaitingText("desk")).toBe("Waiting for desk");
  expect(runMovedText({ from: "desk", to: "cloud-pod", back: false })).toBe("Went on on cloud-pod after desk went offline. Something may be left over on desk.");
  expect(runMovedText({ from: "cloud-pod", to: "desk", back: true })).toBe("Back on desk");
  expect(runWaitingForComputer({ provider: "acp", acpPreset: "antigravity-acp" }).text).toBe("Waits for a computer with Antigravity");
  expect(runWaitingForComputer({ provider: "acp", acpPreset: "claude-acp", acpCwd: "/work/repo" }).text).toBe("Waits for a computer with Claude Code and its folder");
  expect(runWaitingForComputer({ provider: "acp", acpPreset: "custom", acpCommand: "/opt/bin/my-agent" })).toEqual({
    text: "Waits for a computer with my-agent",
    why: "No online computer has my-agent ready to run.",
  });
  expect(runWaitingForComputer({ provider: "anthropic" }).text).toBe("Waits for a computer with Anthropic");
  expect(runWaitingForComputer().text).toBe("Waits for a computer with a signed-in AI");
});
