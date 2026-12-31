import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helmdCloudFolder, pageCalls } from "../../electron/page-calls";

let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "helm-pages-"))); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function calls(folder: string, fails = "") {
  const opened: string[] = [], shown: string[] = [], asked: unknown[] = [], app: unknown[] = [];
  const handlers = pageCalls({
    openRecorder: () => { app.push("panel"); return { recording: false }; },
    exportClip: async (input) => { app.push(input); return { ok: true }; },
    askShell: async (method, params) => { asked.push([method, params]); return "answer"; },
    telemetry: { status: () => ({ enabled: true }) as never, setEnabled: (enabled) => ({ enabled }) as never },
    diagnostics: () => ({ appVersion: "1" }) as never,
    cloudFolder: async () => folder,
    openArdia: async (url) => { opened.push(url); return !fails; },
    openPath: async (path) => { opened.push(path); return fails; },
    reveal: (path) => { shown.push(path); },
    search: { toggle: async (opening) => { app.push(opening); return { open: true }; }, more: (more) => { app.push(more); } },
  });
  return { handlers, opened, shown, asked, app };
}

test("the Cloud folder is made and opened; an app in its place is only shown, never started", async () => {
  const plain = calls(join(dir, "Helm/Cloud"));
  expect(await plain.handlers["cloudFolder.open"]({})).toEqual({ ok: true });
  expect(plain.opened).toEqual([join(dir, "Helm/Cloud")]);
  expect(existsSync(join(dir, "Helm/Cloud"))).toBe(true);

  mkdirSync(join(dir, "Evil.app"));
  symlinkSync(join(dir, "Evil.app"), join(dir, "Innocent"));
  for (const path of ["Evil.app", "Innocent"]) {
    const app = calls(join(dir, path));
    await app.handlers["cloudFolder.open"]({});
    expect([app.opened, app.shown]).toEqual([[], [join(dir, "Evil.app")]]);
  }

  writeFileSync(join(dir, "file"), "x");
  const file = calls(join(dir, "file"));
  await expect(file.handlers["cloudFolder.open"]({}) as Promise<unknown>).rejects.toThrow("not there");
  expect(file.opened).toEqual([]);
  await expect(calls(dir, "no program").handlers["cloudFolder.open"]({}) as Promise<unknown>).rejects.toThrow("could not be opened");
});

test("dictation calls go to the hidden page, crash reporting is answered here", async () => {
  const { handlers, asked } = calls(dir);
  expect(await handlers["recordings.retry"]({ id: "a" })).toBe("answer");
  await handlers["hotkeys.pause"]({ on: true });
  expect(asked).toEqual([["recordings.retry", { id: "a" }], ["hotkeys.pause", { on: true }]]);
  expect(await handlers["telemetry.set"]({ enabled: false })).toEqual({ enabled: false } as never);
});

test("helmd says where the folder is, and only a whole path is taken", async () => {
  let folder: unknown = "/home/me/Helm/Cloud", token: string | null = "";
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => { token = req.headers.get("authorization"); return Response.json({ id: "x", ok: true, result: { folderPath: folder } }); } });
  try {
    const url = `http://127.0.0.1:${server.port}`;
    expect(await helmdCloudFolder(url, "owner")).toBe("/home/me/Helm/Cloud");
    expect(token).toBe("Bearer owner");
    folder = "relative";
    await expect(helmdCloudFolder(url, undefined)).rejects.toThrow("could not tell");
  } finally { server.stop(true); }
  await expect(helmdCloudFolder("http://127.0.0.1:1", undefined)).rejects.toThrow("could not tell");
});

test("a page can open the recorder panel, and that is all: nothing reaches the page that records", async () => {
  const { handlers, asked, app } = calls(dir);
  expect(await handlers["recorder.open"]({})).toEqual({ recording: false });
  await handlers["clips.export"]({ id: "clp_1", format: "mp4" });
  expect([asked, app]).toEqual([[], ["panel", { id: "clp_1", format: "mp4" }]]);
});

test("the browser's settings: always the same address", async () => {
  const app = calls(dir);
  expect(await app.handlers["browserSettings.open"]({ url: "https://example.com" })).toEqual({ ok: true });
  expect(app.opened).toEqual(["ardia://settings"]);
  await expect(calls(dir, "no").handlers["browserSettings.open"]({}) as Promise<unknown>).rejects.toThrow("didn't open");
});
