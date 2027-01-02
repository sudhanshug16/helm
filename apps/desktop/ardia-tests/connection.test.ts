// Helm's key may come while Ardia runs: src/connection.ts with a made-up Ardia and a made-up helmd.
import { expect, mock, test } from "bun:test";

const event = { on: () => {} };
let setup = "", dialled: (string | undefined)[] = [], accepted = "new-key";
mock.module("ardia/fs", () => ({ paths: () => ({ configDir: "/c", homeDir: "/Users/me" }), readText: async () => { if (!setup) throw new Error("none"); return setup; } }));
mock.module("ardia/secrets", () => ({ get: async () => null }));
mock.module("ardia/net", () => ({
  message: event, closed: event, close: () => {}, send: async () => {}, fetch: async () => ({ status: 200, body: "{}" }),
  websocket: async (_url: string, options: { headers: Record<string, string> }) => {
    dialled.push(options.headers.authorization);
    if (options.headers.authorization !== `Bearer ${accepted}`) throw new Error("401");
    return { id: 1 };
  },
}));
const { Connection } = await import("../ardia-plugin/src/connection.ts");

test("a key that Helm writes after the plugin started is used at the next try, and so is one that changes", async () => {
  setup = JSON.stringify({ url: "http://helm.localhost:4242", key: "app" });
  const link = new Connection();
  (link as unknown as { wait: number }).wait = 5;
  await link.start();
  await Bun.sleep(1);
  expect(dialled[0]).toBeUndefined();
  setup = JSON.stringify({ url: "http://helm.localhost:4242", key: "app-2", token: "new-key" });
  await Bun.sleep(60);
  expect(dialled.at(-1)).toBe("Bearer new-key");
  expect(link.appKey).toBe("app-2");
  const tries = dialled.length;
  accepted = "newer-key";
  setup = JSON.stringify({ url: "http://helm.localhost:4242", key: "app-2", token: "newer-key" });
  (link as unknown as { wait: number; lost(): void }).wait = 5;
  (link as unknown as { lost(): void }).lost();
  await Bun.sleep(40);
  expect(dialled.slice(tries)).toEqual(["Bearer newer-key"]);
});
