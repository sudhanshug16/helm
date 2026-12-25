import { expect, test } from "bun:test";
import { newId, type HelmStreamEvent } from "@helm/protocol";
import { DeltaBuffer } from "../delta-buffer";

type Delta = Extract<HelmStreamEvent, { type: "message.delta" }>;
const threadId = newId("thread");
const runId = newId("run");
const [m1, m2] = [newId("message"), newId("message")];
const delta = (messageId: Delta["messageId"], text: string): Delta => ({ type: "message.delta", threadId, runId, messageId, delta: text });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("merges a burst per message into one update, keeping text order", async () => {
  const batches: Delta[][] = [];
  const buffer = new DeltaBuffer((events) => batches.push(events), 10);
  for (const c of "Hello") buffer.push(delta(m1, c));
  buffer.push(delta(m2, "Other"));
  buffer.push(delta(m1, "!"));
  expect(batches).toEqual([]);
  await sleep(40);
  expect(batches).toEqual([[delta(m1, "Hello!"), delta(m2, "Other")]]);
});

test("flush applies buffered text at once and only once; the timer re-arms for later text", async () => {
  const batches: Delta[][] = [];
  const buffer = new DeltaBuffer((events) => batches.push(events), 10);
  buffer.push(delta(m1, "a"));
  buffer.flush();
  buffer.flush();
  expect(batches).toEqual([[delta(m1, "a")]]);
  await sleep(40);
  expect(batches).toHaveLength(1);
  buffer.push(delta(m1, "b"));
  await sleep(40);
  expect(batches).toEqual([[delta(m1, "a")], [delta(m1, "b")]]);
});

test("clear drops text from a closed connection", async () => {
  const batches: Delta[][] = [];
  const buffer = new DeltaBuffer((events) => batches.push(events), 10);
  buffer.push(delta(m1, "stale"));
  buffer.clear();
  await sleep(40);
  expect(batches).toEqual([]);
});
