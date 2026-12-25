import { expect, test } from "bun:test";
import { isIdOf, newId } from "../ids";
import { PendingId } from "../pending-id";
import { parseRpcParams } from "../rpc";

test("a draft keeps its id until it changes, is sent or is thrown away", () => {
  const pending = new PendingId("message");
  const id = pending.for("chat a", "hello");
  expect(isIdOf("message", id)).toBe(true);
  expect(pending.for("chat a", "hello")).toBe(id);
  expect(pending.for("chat b", "hello")).not.toBe(id);
  const second = pending.for("chat a", "hello");
  expect(second).not.toBe(id);
  pending.clear(id);
  expect(pending.for("chat a", "hello")).toBe(second);
  pending.clear(second);
  const third = pending.for("chat a", "hello");
  expect(third).not.toBe(second);
  pending.clear();
  expect(pending.for("chat a", "hello")).not.toBe(third);
});

test("ids are optional, checked, and unknown fields are ignored, so older and newer versions understand each other", () => {
  const threadId = "thr_01HZZZZZZZZZZZZZZZZZZZZZZZ" as never;
  expect(parseRpcParams("threads.send", { threadId, content: "hi" })).not.toHaveProperty("messageId");
  expect(() => parseRpcParams("threads.send", { threadId, content: "hi", messageId: "mine" as never })).toThrow();
  // What a pod from before `messageId` does with it.
  expect(parseRpcParams("threads.send", { threadId, content: "hi", fromTheFuture: 1 } as never)).not.toHaveProperty("fromTheFuture");
});

test("ids work without `crypto`, as on the phone", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: undefined });
  try {
    // A later time than any id so far, so that its random part is drawn anew.
    const ids = Array.from({ length: 500 }, (_, i) => newId("message", Date.now() + 1_000 + i));
    expect(ids.every((id) => isIdOf("message", id))).toBe(true);
    expect(new Set(ids.map((id) => id.slice(-16))).size).toBe(500);
  } finally {
    Object.defineProperty(globalThis, "crypto", original);
  }
});
