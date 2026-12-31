import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { helmdRpc } from "../../electron/helmd-rpc";
import { watchPower } from "../../electron/power";

const settle = (ms = 20) => Bun.sleep(ms);

test("helmd hears of sleep at once and of waking after that, again until it answers", async () => {
  const power = new EventEmitter();
  const told: string[] = [];
  let slept!: () => void, down = 2;
  watchPower(power, (method) => {
    told.push(method);
    if (method === "power.sleeping") return new Promise((done) => { slept = () => done({}); });
    return down-- > 0 ? Promise.reject(new Error("connection refused")) : Promise.resolve({});
  }, 1);
  power.emit("suspend");
  expect(told).toEqual(["power.sleeping"]);
  // The computer slept before the answer came.
  power.emit("resume");
  await settle();
  expect(told).toEqual(["power.sleeping"]);
  slept();
  await settle();
  expect(told).toEqual(["power.sleeping", "power.woke", "power.woke", "power.woke"]);
});

test("a second sleep ends the waking of the first", async () => {
  const power = new EventEmitter();
  const told: string[] = [];
  watchPower(power, async (method) => { told.push(method); return method === "power.sleeping" ? {} : undefined; }, 10);
  power.emit("suspend");
  power.emit("resume");
  await settle(5);
  power.emit("suspend");
  await settle(40);
  expect(told).toEqual(["power.sleeping", "power.woke", "power.sleeping"]);
});

test("a helmd that hangs or is gone holds nothing up", async () => {
  const seen: unknown[] = [];
  const helmd = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    const { method, params } = await request.json() as { method: string; params: unknown };
    seen.push([request.headers.get("authorization"), method, params]);
    return method === "power.woke" ? new Promise<Response>(() => {}) : Response.json({ ok: true, result: {} });
  } });
  const origin = `http://127.0.0.1:${helmd.port}`;
  try {
    expect(await helmdRpc<object>(origin, "owner", "power.sleeping", {})).toEqual({});
    expect(seen).toEqual([["Bearer owner", "power.sleeping", {}]]);
    await expect(helmdRpc(origin, "owner", "power.woke", {}, 30)).rejects.toThrow();
  } finally { await helmd.stop(true); }
  await expect(helmdRpc(origin, "owner", "power.woke", {})).rejects.toThrow();
});
