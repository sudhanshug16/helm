import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { newId, type Task, type TaskId } from "@helm/protocol";
import { clearAllDrafts } from "../lib/drafts";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { BoardView } from "../views/BoardView";
import { button, click, field, installDom, press, type, type TestDom } from "./helpers/dom";

const initial: HelmState = { ...useHelmStore.getInitialState() };
let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
beforeEach(() => useHelmStore.setState({ call: (() => new Promise(() => {})) as unknown as HelmState["call"] }));
afterEach(async () => {
  await dom.cleanup();
  clearAllDrafts();
  sessionStorage.clear();
  localStorage.clear();
  useHelmStore.setState(initial, true);
});
afterAll(() => dom.restore());

/** `count` tasks, newest first: number 1 is the first row. */
const makeTasks = (count: number, status: Task["status"], prefix = "T"): Task[] => Array.from({ length: count }, (_, index) => {
  const at = new Date(Date.UTC(2026, 0, 1) - index * 60_000).toISOString();
  return { id: newId("task") as TaskId, key: `${prefix}-${index + 1}`, title: `Synthetic ${prefix} ${index + 1}`, description: "", status, priority: "medium",
    labels: [], createdBy: "owner", createdAt: at, updatedAt: at } as unknown as Task;
});

const keys = (root: ParentNode) => [...root.querySelectorAll("[data-task]")].map((row) => row.querySelector(".font-mono")!.textContent);
const more = (root: ParentNode) => [...root.querySelectorAll("button")].find((item) => item.textContent === "Show more tasks");
const headerCount = (root: ParentNode, label: string) => root.querySelector(`section[aria-label="${label}"] header h2 + span`)!.textContent;
/** A Segmented option, whatever count it carries. */
const showList = (root: ParentNode, label: string) =>
  click([...root.querySelectorAll<HTMLButtonElement>('[aria-label="Collection"] button')].find((item) => item.textContent!.startsWith(label))!);
const scroller = (root: ParentNode) => root.querySelector<HTMLElement>("div.overflow-y-auto:has(> .pb-10)")!;

async function mountShipped(count: number, archived = 0) {
  const shipped = makeTasks(count, "shipped");
  useHelmStore.setState({ history: { shipped, archived: makeTasks(archived, "archived", "A") } });
  const { container } = await dom.mount(<BoardView addFocus={0} />);
  await showList(container, "Shipped");
  return { container, shipped };
}

describe("Board: Shipped and Archived render 100 tasks at a time", () => {
  test.each([0, 99, 100])("%d tasks all render, with no button", async (count) => {
    const { container } = await mountShipped(count);
    expect(keys(container)).toHaveLength(count);
    expect(more(container)).toBeUndefined();
  });

  test("more than 100: each click adds 100, the header keeps the full count", async () => {
    const { container } = await mountShipped(250);
    expect(keys(container)).toEqual(Array.from({ length: 100 }, (_, index) => `T-${index + 1}`));
    expect(headerCount(container, "Shipped")).toBe("250");
    // A plain focusable button that comes right after the last row, so Tab reaches it.
    const show = more(container)!;
    expect(show.disabled).toBe(false);
    expect(show.tabIndex).toBe(0);
    const buttons = [...container.querySelectorAll("section button")];
    // 100 rows × 2 sibling buttons (TaskStatusMenu + open-task button), then Show more tasks right after the last row.
    expect(buttons.indexOf(show)).toBe(200);
    expect(buttons.at(-1)).toBe(show);
    await click(show);
    expect(keys(container)).toHaveLength(200);
    await click(more(container)!);
    expect(keys(container)).toHaveLength(250);
    expect(keys(container).at(-1)).toBe("T-250");
    expect(more(container)).toBeUndefined();
    expect(headerCount(container, "Shipped")).toBe("250");
  });

  test("the filter finds a task beyond the limit, and that task opens", async () => {
    const { container, shipped } = await mountShipped(250);
    await type(field(container, "Filter tasks"), "T-240");
    expect(keys(container)).toEqual(["T-240"]);
    expect(headerCount(container, "Shipped")).toBe("1");
    await click(container.querySelector<HTMLElement>("[data-task]")!);
    expect(useHelmStore.getState().taskId).toBe(shipped[239]!.id);
  });

  test("previous / next cross the limit", async () => {
    const { container, shipped } = await mountShipped(250);
    await click([...container.querySelectorAll<HTMLElement>("[data-task]")].at(-1)!);
    expect(useHelmStore.getState().taskId).toBe(shipped[99]!.id);
    await click(button(container, "Next task"));
    expect(useHelmStore.getState().taskId).toBe(shipped[100]!.id);
    await press(document.body, "]");
    expect(useHelmStore.getState().taskId).toBe(shipped[101]!.id);
    await click(button(container, "Previous task"));
    await click(button(container, "Previous task"));
    expect(useHelmStore.getState().taskId).toBe(shipped[99]!.id);
  });

  test("a task beyond the limit opens from elsewhere, with working previous / next", async () => {
    const { container, shipped } = await mountShipped(250);
    await act(async () => useHelmStore.getState().openTask(shipped[199]!.id));
    expect(container.textContent).toContain("Synthetic T 200");
    expect(button(container, "Previous task").disabled).toBe(false);
    expect(button(container, "Next task").disabled).toBe(false);
    await act(async () => useHelmStore.getState().openTask(shipped[249]!.id));
    expect(button(container, "Next task").disabled).toBe(true);
    expect(keys(container)).toHaveLength(100);
  });

  test("switching lists keeps each list's own limit and scroll position", async () => {
    const { container } = await mountShipped(250, 150);
    await click(more(container)!);
    scroller(container).scrollTop = 7_000;
    await showList(container, "Archived");
    expect(keys(container)).toHaveLength(100);
    expect(scroller(container).scrollTop).toBe(0);
    scroller(container).scrollTop = 1_200;
    await showList(container, "Shipped");
    expect(keys(container)).toHaveLength(200);
    expect(scroller(container).scrollTop).toBe(7_000);
    await showList(container, "Active");
    await showList(container, "Archived");
    expect(keys(container)).toHaveLength(100);
    expect(scroller(container).scrollTop).toBe(1_200);
  });

  test.each(["board", "list"])("the active Board (%s layout) shows every task", async (layout) => {
    localStorage.setItem("helm.board.view", layout);
    useHelmStore.setState({ tasks: makeTasks(250, "working") });
    const { container } = await dom.mount(<BoardView addFocus={0} />);
    expect(keys(container)).toHaveLength(250);
    expect(more(container)).toBeUndefined();
  });
});
