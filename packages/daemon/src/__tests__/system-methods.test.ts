import { afterAll, expect, test } from "bun:test";
import { DaemonSystemMethods, type DaemonSystemMethod, type DaemonSystemOutput } from "@helm/protocol";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const started: TestDaemon[] = [];
afterAll(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  cleanupDirs();
});

const parse = <M extends DaemonSystemMethod>(method: M, value: unknown) => DaemonSystemMethods[method].output.parse(value) as DaemonSystemOutput<M>;

test("secrets are write-only: set returns a reference, list returns names, delete removes them", async () => {
  const t = await startDaemon();
  started.push(t);
  expect(parse("secrets.set", await t.rpc("secrets.set", { name: "linear_token", value: "lin_api_123" }))).toEqual({ ref: "secret:linear_token" });
  const listed = parse("secrets.list", await t.rpc("secrets.list"));
  expect(listed.names).toEqual(["linear_token"]);
  expect(JSON.stringify(listed)).not.toContain("lin_api_123");

  expect(parse("secrets.delete", await t.rpc("secrets.delete", { name: "linear_token" }))).toEqual({ deleted: true });
  expect(parse("secrets.delete", await t.rpc("secrets.delete", { name: "linear_token" }))).toEqual({ deleted: false });
  expect(parse("secrets.list", await t.rpc("secrets.list")).names).toEqual([]);
});

test("MCP server removal and browser controls answer with their typed outputs", async () => {
  const t = await startDaemon();
  started.push(t);
  await t.rpc("mcp.servers.register", { id: "linear", name: "Linear", transport: "http", url: "https://mcp.example.com/mcp", enabled: false });
  expect(parse("mcp.servers.remove", await t.rpc("mcp.servers.remove", { id: "linear" }))).toEqual({ ok: true });
  expect(parse("mcp.servers.list", await t.rpc("mcp.servers.list")).servers).toEqual([]);

  expect(parse("browser.stop_all", await t.rpc("browser.stop_all", {}))).toEqual({ ok: true });
  const pairing = parse("browser.pairing", await t.rpc("browser.pairing"));
  expect(pairing.endpoint).toMatch(/^ws:\/\/.+\/ws\/chrome-ext$/);
  expect(typeof pairing.token).toBe("string");
});
