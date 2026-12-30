import { afterAll, beforeAll, expect, test } from "bun:test";
import { act } from "react";
import { resolveTheme, useThemeEffect } from "../lib/theme";
import { installDom, type TestDom } from "./helpers/dom";

let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
afterAll(async () => { await dom.cleanup(); await dom.restore(); });

test("a page follows the system, then the browser around it, and nobody else", async () => {
  let light = true, changed = () => {};
  const posted: unknown[] = [];
  window.matchMedia = (() => ({ get matches() { return light; }, addEventListener: (_type: string, listener: () => void) => { changed = listener; }, removeEventListener: () => {} })) as never;
  window.postMessage = ((data: unknown) => { posted.push(data); }) as never;
  const say = (origin: string, helmTheme: string) => act(async () => {
    window.dispatchEvent(new (window as unknown as { MessageEvent: typeof MessageEvent }).MessageEvent("message", { data: { helmTheme }, origin, source: window }));
  });
  const Page = () => { useThemeEffect(); return null; };
  await dom.mount(<Page />);
  const shown = () => document.documentElement.dataset.theme;
  expect(shown()).toBe("light");
  expect(posted).toEqual(["helm-theme?"]);
  light = false; changed();
  expect(shown()).toBe("dark");
  await say("https://elsewhere.example", "light");
  expect(shown()).toBe("dark");
  await say(window.location.origin, "light");
  expect(shown()).toBe("light");
  expect(resolveTheme()).toBe("light");
});
