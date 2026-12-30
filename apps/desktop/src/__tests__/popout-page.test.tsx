import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { placeUrl } from "../lib/places-url";
import { NEW_CHAT_SEARCH, parsePopoutKey, POPOUT_SECTIONS, popoutLabel, popoutTargetFromSearch, type PopoutSectionId } from "../lib/popout";
import { PopoutShell } from "../components/PopoutShell";
import { Toast } from "../components/ui";
import { popoutView, useHelmStore, type HelmState } from "../store/useHelmStore";
import { StudioWorkspace } from "../views/studio/StudioWorkspace";
import { installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";
import { fakeStudio } from "./helpers/studio-fake";

const { initial, renderState } = storeHarness();
const target = (section: PopoutSectionId) => parsePopoutKey(`section:${section}`)!;

describe("which page an address opens", () => {
  test("section keys round-trip; anything else is rejected", () => {
    for (const bad of ["section:app", "section:browser", "section:nope", "app:app_slack", "app_gmail", "section:", "board", "", undefined, null]) expect(parsePopoutKey(bad)).toBeUndefined();
    for (const section of POPOUT_SECTIONS) expect(parsePopoutKey(`section:${section}`)).toEqual({ section, key: `section:${section}` });
    expect(popoutLabel(target("agents"))).toBe("Chat");
    expect(popoutLabel(target("memory"))).toBe("Memory");
    expect(popoutView(target("board"))).toEqual({ section: "board", activeAppId: undefined });
    expect(popoutView(undefined)).toEqual({});
  });

  test("the page comes from `?popout=` with `bare=1`; every other address goes to the new chat page", () => {
    expect(popoutTargetFromSearch("?x=1&popout=section:clips&bare=1")?.key).toBe("section:clips");
    for (const other of ["", "?popout=garbage&bare=1", "?popout=section:browser&bare=1", "?popout=section:clips"]) expect(popoutTargetFromSearch(other)).toBeUndefined();
    // Following it must land on a page, or it would go round in circles.
    expect(new URL(NEW_CHAT_SEARCH, "http://helm.localhost:4242/app/").href).toBe(placeUrl("http://helm.localhost:4242", { place: "new-chat" }));
    expect(popoutTargetFromSearch(new URL(NEW_CHAT_SEARCH, "http://helm.localhost:4242/app/").search)?.section).toBe("agents");
  });
});

describe("PopoutShell", () => {
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  afterEach(async () => { await dom.cleanup(); });
  afterAll(() => dom.restore());

  test("every section renders its page once connected, and says it connects before", async () => {
    const marks: Record<PopoutSectionId, string> = {
      board: 'aria-label="Filter tasks"', apps: 'aria-label="Apps section"', agents: "Set up Helm", clips: "data-record-clip", memory: "Search what Helm remembers", settings: 'aria-label="Settings"',
    };
    for (const section of POPOUT_SECTIONS) {
      const start = (async () => {}) as HelmState["start"], stop = () => {};
      useHelmStore.setState({ ...initial, mode: "connecting", section, start, stop, callSystem: (async () => ({ items: [], clips: [] })) as never, call: (async () => ({ items: [] })) as never });
      const { container, unmount } = await dom.mount(<PopoutShell target={target(section)} />);
      expect(container.querySelector(`[data-popout-connecting="section:${section}"]`)).toBeTruthy();
      await act(async () => { useHelmStore.setState({ mode: "live" }); await Bun.sleep(0); });
      for (let i = 0; i < 100 && !container.innerHTML.includes(marks[section]); i++) await act(async () => { await Bun.sleep(20); });
      expect({ section, shown: container.innerHTML.includes(marks[section]) }).toEqual({ section, shown: true });
      await unmount();
    }
  });

  test("`C` on the Board goes to its quick add, not while typing; elsewhere it does nothing", async () => {
    const start = (async () => {}) as HelmState["start"], stop = () => {};
    useHelmStore.setState({ mode: "live", section: "board", start, stop, call: (async () => ({ items: [] })) as never });
    const { container } = await dom.mount(<PopoutShell target={target("board")} />);
    const add = container.querySelector<HTMLElement>('[aria-label="New task"]')!;
    const filter = container.querySelector<HTMLElement>("#board-filter")!;
    const c = (node: Element) => act(async () => { node.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true, cancelable: true })); });
    filter.focus();
    await c(filter);
    expect(document.activeElement).toBe(filter);
    filter.blur();
    await c(document.body);
    expect(document.activeElement).toBe(add);
  });

  test("an App's Ask Helm button starts a new chat", async () => {
    const { api } = fakeStudio();
    const { draft } = await api.create({ name: "Rota" });
    let started = 0;
    useHelmStore.setState({ mode: "live", startNewChat: () => { started++; } });
    const { container } = await dom.mount(<StudioWorkspace api={api} initial={{ apps: [], open: await api.get(draft.id) }} />);
    await act(async () => { container.querySelector<HTMLElement>("[data-studio-ask-helm]")!.click(); });
    expect(started).toBe(1);
  });

  test("a notice shows at the bottom of the page with its action, or inside an open dialog", async () => {
    const start = (async () => {}) as HelmState["start"], stop = () => {};
    let pressed = 0;
    useHelmStore.setState({ mode: "live", section: "board", start, stop, call: (async () => ({ items: [] })) as never });
    await dom.mount(<PopoutShell target={target("board")} />);
    await act(async () => useHelmStore.getState().notify("Task archived", { label: "Undo", onClick: () => { pressed++; } }));
    const toast = document.querySelector<HTMLElement>("[data-toast]")!;
    expect(toast.parentElement).toBe(document.body);
    expect(toast.textContent).toContain("Task archived");
    await act(async () => { toast.querySelector<HTMLElement>("[data-toast-action]")!.click(); });
    expect(pressed).toBe(1);
    await act(async () => { toast.querySelector<HTMLElement>('[aria-label="Dismiss notification"]')!.click(); });
    expect(document.querySelector("[data-toast]")).toBeNull();

    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    await act(async () => useHelmStore.getState().notify("Saved"));
    expect(dialog.querySelector("[data-toast]")).toBeTruthy();
  });
});

test("the toast is centred at the bottom", () => {
  renderState({});
  expect(renderToStaticMarkup(<Toast text="Saved" onDismiss={() => {}} />)).toContain("bottom-5 left-1/2");
});
