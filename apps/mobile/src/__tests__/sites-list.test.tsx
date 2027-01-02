/** The phone's Sites list: the Web Apps saved in Helm, opened on the phone. */
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import "./helpers/native-mocks";
import type { WebApp } from "@helm/protocol";
import { installDom } from "./helpers/dom";

const { Linking } = await import("react-native");
const { SitesList, openOnPhone } = await import("../components/sites-list");
const site = (name: string, url: string, order = 0): WebApp => ({ id: name.toLowerCase(), name, url, order, createdAt: "2026-12-07T12:00:00.000Z" });

let dom: Awaited<ReturnType<typeof installDom>>;
beforeAll(async () => { dom = await installDom(); }, 30_000);
afterEach(() => dom.unmount());
afterAll(() => dom?.restore());

const text = async (apps?: WebApp[]) => (await dom.mount(<SitesList apps={apps} onOpen={() => undefined} />)).text();

test("Sites show in their order with their host, without addresses the phone must not open", async () => {
  const shown = await text([site("Notes", "https://www.notes.example/home", 2), site("Chat", "https://chat.example/", 1), site("Local", "file:///etc/passwd")]);
  expect(shown).toMatch(/Sites2Chatchat\.example.*Notesnotes\.example/);
  expect(shown).not.toContain("Local");
  const loadingView = await dom.mount(<SitesList apps={undefined} onOpen={() => undefined} />);
  expect(loadingView.text()).toBe("");
  await new Promise((resolve) => setTimeout(resolve, 330));
  expect(loadingView.text()).toContain("Loading sites");
  expect(await text([])).toContain("No sites yet");
});

test("only plain web addresses open on the phone", async () => {
  const openURL = spyOn(Linking, "openURL").mockResolvedValue(undefined as never);
  try {
    await openOnPhone("https://chat.example");
    for (const url of ["javascript:alert(1)", "https://user:pass@chat.example/"]) await expect(openOnPhone(url)).rejects.toThrow("Only http(s) links");
    expect(openURL.mock.calls).toEqual([["https://chat.example/"]]);
  } finally {
    openURL.mockRestore();
  }
});
