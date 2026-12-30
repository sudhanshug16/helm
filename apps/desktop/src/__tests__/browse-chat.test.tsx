import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { act } from "react";
import { BrowseChat } from "../components/BrowseChat";
import { addPendingAttachments, clearAllPendingAttachments } from "../lib/attachments";
import { clearAllDrafts, MAX_STORED_DRAFT_LENGTH, sendIdFor, setDraft } from "../lib/drafts";
import { installDom, type TestDom } from "./helpers/dom";

let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
afterEach(async () => { await dom.cleanup(); clearAllPendingAttachments(); clearAllDrafts(); });
afterAll(() => dom.restore());

const said = (data: unknown) => act(async () => {
  window.dispatchEvent(Object.assign(new Event("message"), { data, origin: window.location.origin, source: window }));
});

test("the pair is there only once the plugin in Ardia answers", async () => {
  const { container: page } = await dom.mount(<BrowseChat draftKey="composer:draft" />);
  expect(page.querySelector("[data-browse-chat]")).toBeNull();
  await said({ helmTheme: "dark" });
  expect(page.querySelector("[data-browse-chat]")).toBeNull();
  await said({ helmCanBrowse: true });
  expect(page.querySelector("[data-browse-chat]")?.textContent).toBe("BrowseChat");
  // The selected side is no button.
  expect([...page.querySelectorAll("button")].map((item) => item.textContent)).toEqual(["Browse"]);
});

test("Browse takes this tab, unless something here would go with the page", async () => {
  const { container: page } = await dom.mount(<BrowseChat draftKey="composer:draft" />);
  await said({ helmCanBrowse: true });
  const asked: unknown[] = [], post = window.postMessage;
  window.postMessage = ((data: unknown) => { asked.push(data); }) as typeof window.postMessage;
  try {
    const press = () => act(async () => page.querySelector<HTMLButtonElement>("[data-browse]")!.click());
    setDraft("composer:draft", "half a thought");
    await press();
    setDraft("composer:draft", "x".repeat(MAX_STORED_DRAFT_LENGTH + 1));
    await press();
    setDraft("composer:draft", "");
    addPendingAttachments("composer:draft", [new File(["x"], "notes.txt")], () => new Promise(() => {}));
    await press();
    clearAllPendingAttachments();
    sendIdFor("composer:draft", "message", ["on its way", [], false]);
    await press();
  } finally { window.postMessage = post; }
  expect(asked).toEqual([{ helmBrowse: "here" }, { helmBrowse: "beside" }, { helmBrowse: "beside" }, { helmBrowse: "beside" }]);
});
