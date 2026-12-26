import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AutomationManifestSchema,
  AutomationSourceSchema,
  helmAgentTemplate,
  newId,
  nowIso,
  type AgentId,
  type AgentRole,
  type AutomationSummary,
  type Task,
  type TaskId,
  type Thread,
  type ThreadId,
} from "@helm/protocol";
import { BrowserSidePanel } from "../components/BrowserChrome";
import { clampPaneSize, ResizeHandle, useResizablePane } from "../components/ResizeHandle";
import { TaskDetailDrawer, TaskTopPanel } from "../components/TaskDetailDrawer";
import type { HubAutomationsApi } from "../lib/helm-client";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { AutomationsWorkspace } from "../views/AutomationsView";
import { SettingsLayout } from "../views/SettingsView";
import { installDom, type TestDom } from "./helpers/dom";
import { restoreServerState } from "./helpers/store";

const initial: HelmState = { ...useHelmStore.getInitialState() };
let dom: TestDom;

beforeAll(async () => {
  dom = await installDom();
});

afterEach(async () => {
  await dom.cleanup();
  localStorage.clear();
  document.body.style.userSelect = "";
  useHelmStore.setState(initial, true);
  restoreServerState(useHelmStore.getInitialState(), initial);
});

afterAll(() => dom.restore());

function pointerEvt(type: string, init: { clientX?: number; clientY?: number; button?: number; pointerId?: number } = {}) {
  const Ctor = (window as unknown as { PointerEvent?: typeof MouseEvent }).PointerEvent ?? MouseEvent;
  return new Ctor(type, { bubbles: true, cancelable: true, button: 0, ...init });
}

function mouseEvt(type: string, init: { clientX?: number; clientY?: number; button?: number } = {}) {
  return new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
}

function keyEvt(key: string, init: { shiftKey?: boolean } = {}) {
  return new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
}

function PaneHarness({
  storageKey,
  defaultSize,
  min,
  max,
  orientation = "vertical",
  edge = "end",
  label = "Resize pane",
  onDraggingChange,
  passReset = true,
}: {
  storageKey: string;
  defaultSize: number;
  min: number;
  max: number;
  orientation?: "vertical" | "horizontal";
  edge?: "start" | "end";
  label?: string;
  onDraggingChange?: (dragging: boolean) => void;
  passReset?: boolean;
}) {
  const pane = useResizablePane(storageKey, { defaultSize, min, max });
  return (
    <div data-pane-root data-size={pane.size} data-pane-dragging={String(pane.dragging)}>
      <ResizeHandle
        orientation={orientation}
        edge={edge}
        size={pane.size}
        min={min}
        max={max}
        defaultSize={defaultSize}
        onResize={pane.setSize}
        {...(passReset ? { onReset: pane.reset } : {})}
        onDraggingChange={(active) => {
          pane.setDragging(active);
          onDraggingChange?.(active);
        }}
        label={label}
      />
      <button type="button" data-set-310 onClick={() => pane.setSize(310.6)}>set</button>
      <button type="button" data-reset onClick={() => pane.reset()}>reset</button>
    </div>
  );
}

describe("clampPaneSize", () => {
  test("clamps values to [min, max] and rounds to integer pixels", () => {
    expect(clampPaneSize(250, 200, 400)).toBe(250);
    expect(clampPaneSize(250.4, 200, 400)).toBe(250);
    expect(clampPaneSize(250.6, 200, 400)).toBe(251);
    expect(clampPaneSize(120, 200, 400)).toBe(200);
    expect(clampPaneSize(900, 200, 400)).toBe(400);
    expect(clampPaneSize(Number.NaN, 200, 400)).toBe(200);
    expect(clampPaneSize(Number.POSITIVE_INFINITY, 200, 400)).toBe(200);
    expect(clampPaneSize(300, 400, 200)).toBe(300);
    expect(clampPaneSize(100, 400, 200)).toBe(200);
  });
});

describe("useResizablePane persistence & reset", () => {
  test("reads defaultSize when unset, persists rounded/clamped updates under helm.pane.<key>, and resets cleanly", async () => {
    const view = await dom.mount(<PaneHarness storageKey="sidebar" defaultSize={240} min={180} max={360} />);
    const root = () => view.container.querySelector("[data-pane-root]")!;

    expect(root().getAttribute("data-size")).toBe("240");
    expect(localStorage.getItem("helm.pane.sidebar")).toBeNull();

    await act(async () => {
      view.container.querySelector<HTMLButtonElement>("[data-set-310]")!.click();
    });
    expect(root().getAttribute("data-size")).toBe("311");
    expect(localStorage.getItem("helm.pane.sidebar")).toBe("311");

    // Remounting picks up the stored size.
    await view.unmount();
    const view2 = await dom.mount(<PaneHarness storageKey="sidebar" defaultSize={240} min={180} max={360} />);
    expect(view2.container.querySelector("[data-pane-root]")!.getAttribute("data-size")).toBe("311");

    // Resetting restores defaultSize and clears the stored override.
    await act(async () => {
      view2.container.querySelector<HTMLButtonElement>("[data-reset]")!.click();
    });
    expect(view2.container.querySelector("[data-pane-root]")!.getAttribute("data-size")).toBe("240");
    expect(localStorage.getItem("helm.pane.sidebar")).toBeNull();
  });

  test("clamps out-of-range stored values and falls back on malformed or failing storage", async () => {
    localStorage.setItem("helm.pane.clamped-low", "50");
    localStorage.setItem("helm.pane.clamped-high", "9999");
    localStorage.setItem("helm.pane.corrupt", "not-a-number");

    const low = await dom.mount(<PaneHarness storageKey="clamped-low" defaultSize={250} min={200} max={400} />);
    expect(low.container.querySelector("[data-pane-root]")!.getAttribute("data-size")).toBe("200");

    const high = await dom.mount(<PaneHarness storageKey="clamped-high" defaultSize={250} min={200} max={400} />);
    expect(high.container.querySelector("[data-pane-root]")!.getAttribute("data-size")).toBe("400");

    const corrupt = await dom.mount(<PaneHarness storageKey="corrupt" defaultSize={250} min={200} max={400} />);
    expect(corrupt.container.querySelector("[data-pane-root]")!.getAttribute("data-size")).toBe("250");

    // Throwing localStorage never breaks mounting or resizing.
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: () => { throw new Error("SecurityError"); },
        setItem: () => { throw new Error("QuotaExceededError"); },
        removeItem: () => { throw new Error("SecurityError"); },
      },
    });
    try {
      const safe = await dom.mount(<PaneHarness storageKey="blocked" defaultSize={260} min={180} max={360} />);
      expect(safe.container.querySelector("[data-pane-root]")!.getAttribute("data-size")).toBe("260");
      await act(async () => {
        safe.container.querySelector<HTMLButtonElement>("[data-set-310]")!.click();
      });
      expect(safe.container.querySelector("[data-pane-root]")!.getAttribute("data-size")).toBe("311");
    } finally {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
    }
  });
});

describe("ResizeHandle interactions", () => {
  test("renders accessible separator metadata and title", async () => {
    const view = await dom.mount(
      <PaneHarness storageKey="aria" defaultSize={280} min={200} max={440} orientation="vertical" edge="end" label="Resize sidebar" />,
    );
    const sep = view.container.querySelector<HTMLElement>('[role="separator"]')!;
    expect(sep).toBeTruthy();
    expect(sep.getAttribute("data-resize-handle")).toBe("vertical");
    expect(sep.getAttribute("aria-orientation")).toBe("vertical");
    expect(sep.getAttribute("aria-label")).toBe("Resize sidebar");
    expect(sep.getAttribute("aria-valuenow")).toBe("280");
    expect(sep.getAttribute("aria-valuemin")).toBe("200");
    expect(sep.getAttribute("aria-valuemax")).toBe("440");
    expect(sep.getAttribute("tabindex")).toBe("0");
    expect(sep.getAttribute("title")).toBe("Resize sidebar · Double-click to reset");
  });

  test("vertical edge='end': dragging right grows, dragging left shrinks, clamps, and manages shield + body userSelect", async () => {
    const draggingEvents: boolean[] = [];
    document.body.style.userSelect = "text";

    const view = await dom.mount(
      <PaneHarness storageKey="v-end" defaultSize={240} min={180} max={360} orientation="vertical" edge="end" onDraggingChange={(v) => draggingEvents.push(v)} />,
    );
    const sep = view.container.querySelector<HTMLElement>('[role="separator"]')!;
    const root = () => view.container.querySelector("[data-pane-root]")!;

    // Right-click does not initiate dragging.
    await act(async () => {
      sep.dispatchEvent(pointerEvt("pointerdown", { clientX: 240, button: 2, pointerId: 1 }));
    });
    expect(draggingEvents).toEqual([]);
    expect(view.container.querySelector("[data-resize-shield]")).toBeNull();

    // Primary button drag right (+60px) -> 300px.
    await act(async () => {
      sep.dispatchEvent(pointerEvt("pointerdown", { clientX: 240, button: 0, pointerId: 1 }));
    });
    expect(draggingEvents).toEqual([true]);
    expect(document.body.style.userSelect).toBe("none");
    expect(sep.getAttribute("data-dragging")).toBe("true");
    const shield = view.container.querySelector<HTMLElement>("[data-resize-shield]")!;
    expect(shield).toBeTruthy();
    expect(shield.className).toContain("fixed");
    expect(shield.className).toContain("inset-0");
    expect(shield.className).toContain("z-50");
    expect(shield.className).toContain("cursor-col-resize");

    await act(async () => {
      window.dispatchEvent(pointerEvt("pointermove", { clientX: 300, pointerId: 1 }));
    });
    expect(root().getAttribute("data-size")).toBe("300");
    expect(sep.getAttribute("aria-valuenow")).toBe("300");

    // Dragging past max clamps at 360; dragging far left clamps at 180.
    await act(async () => {
      window.dispatchEvent(pointerEvt("pointermove", { clientX: 700, pointerId: 1 }));
    });
    expect(root().getAttribute("data-size")).toBe("360");

    await act(async () => {
      window.dispatchEvent(pointerEvt("pointermove", { clientX: 20, pointerId: 1 }));
    });
    expect(root().getAttribute("data-size")).toBe("180");

    // Ending drag cleans up shield, restores body.style.userSelect, and ignores later moves.
    await act(async () => {
      window.dispatchEvent(pointerEvt("pointerup", { clientX: 20, pointerId: 1 }));
    });
    expect(draggingEvents).toEqual([true, false]);
    expect(document.body.style.userSelect).toBe("text");
    expect(view.container.querySelector("[data-resize-shield]")).toBeNull();
    expect(sep.getAttribute("data-dragging")).toBeNull();

    await act(async () => {
      window.dispatchEvent(pointerEvt("pointermove", { clientX: 320, pointerId: 1 }));
    });
    expect(root().getAttribute("data-size")).toBe("180");
  });

  test("vertical edge='start' (right rail): dragging left grows, dragging right shrinks; mouse fallback and pointercancel work", async () => {
    const view = await dom.mount(
      <PaneHarness storageKey="v-start" defaultSize={300} min={220} max={480} orientation="vertical" edge="start" />,
    );
    const sep = view.container.querySelector<HTMLElement>('[role="separator"]')!;
    const root = () => view.container.querySelector("[data-pane-root]")!;

    // Mouse event fallback (happy-dom / non-PointerEvent environments).
    await act(async () => {
      sep.dispatchEvent(mouseEvt("mousedown", { clientX: 800, button: 0 }));
    });
    await act(async () => {
      window.dispatchEvent(mouseEvt("mousemove", { clientX: 720 }));
    });
    expect(root().getAttribute("data-size")).toBe("380");

    await act(async () => {
      window.dispatchEvent(mouseEvt("mousemove", { clientX: 850 }));
    });
    expect(root().getAttribute("data-size")).toBe("250");

    await act(async () => {
      window.dispatchEvent(mouseEvt("mouseup", { clientX: 850 }));
    });
    expect(view.container.querySelector("[data-resize-shield]")).toBeNull();

    // Pointer cancel also cleanly ends drag.
    await act(async () => {
      sep.dispatchEvent(pointerEvt("pointerdown", { clientX: 850, button: 0, pointerId: 2 }));
    });
    expect(view.container.querySelector("[data-resize-shield]")).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(pointerEvt("pointercancel", { clientX: 850, pointerId: 2 }));
    });
    expect(view.container.querySelector("[data-resize-shield]")).toBeNull();

    // Unmounting mid-drag restores document.body.style.userSelect cleanly.
    document.body.style.userSelect = "auto";
    await act(async () => {
      sep.dispatchEvent(pointerEvt("pointerdown", { clientX: 850, button: 0, pointerId: 9 }));
    });
    expect(document.body.style.userSelect).toBe("none");
    await view.unmount();
    expect(document.body.style.userSelect).toBe("auto");
  });

  test("horizontal orientation (edge='end' and edge='start') drags along Y and renders row-resize shield", async () => {
    const top = await dom.mount(
      <PaneHarness storageKey="h-end" defaultSize={280} min={120} max={560} orientation="horizontal" edge="end" />,
    );
    const topSep = top.container.querySelector<HTMLElement>('[role="separator"]')!;
    expect(topSep.getAttribute("data-resize-handle")).toBe("horizontal");
    expect(topSep.getAttribute("aria-orientation")).toBe("horizontal");

    await act(async () => {
      topSep.dispatchEvent(pointerEvt("pointerdown", { clientY: 300, pointerId: 3 }));
    });
    expect(top.container.querySelector("[data-resize-shield]")!.className).toContain("cursor-row-resize");

    // Dragging down (+75px) grows top panel to 355px.
    await act(async () => {
      window.dispatchEvent(pointerEvt("pointermove", { clientY: 375, pointerId: 3 }));
      window.dispatchEvent(pointerEvt("pointerup", { clientY: 375, pointerId: 3 }));
    });
    expect(top.container.querySelector("[data-pane-root]")!.getAttribute("data-size")).toBe("355");

    // Bottom panel (edge='start'): dragging up (-50px) grows pane by +50px.
    const bottom = await dom.mount(
      <PaneHarness storageKey="h-start" defaultSize={200} min={100} max={400} orientation="horizontal" edge="start" />,
    );
    const bottomSep = bottom.container.querySelector<HTMLElement>('[role="separator"]')!;
    await act(async () => {
      bottomSep.dispatchEvent(pointerEvt("pointerdown", { clientY: 500, pointerId: 4 }));
      window.dispatchEvent(pointerEvt("pointermove", { clientY: 450, pointerId: 4 }));
      window.dispatchEvent(pointerEvt("pointerup", { clientY: 450, pointerId: 4 }));
    });
    expect(bottom.container.querySelector("[data-pane-root]")!.getAttribute("data-size")).toBe("250");
  });

  test("keyboard arrows nudge by 16px (Shift = 48px), Home resets, and double-click resets", async () => {
    const vEnd = await dom.mount(
      <PaneHarness storageKey="kb-v-end" defaultSize={240} min={180} max={360} orientation="vertical" edge="end" />,
    );
    const sep = vEnd.container.querySelector<HTMLElement>('[role="separator"]')!;
    const sizeOf = () => Number(vEnd.container.querySelector("[data-pane-root]")!.getAttribute("data-size"));

    await act(async () => { sep.dispatchEvent(keyEvt("ArrowRight")); });
    expect(sizeOf()).toBe(256);

    await act(async () => { sep.dispatchEvent(keyEvt("ArrowRight", { shiftKey: true })); });
    expect(sizeOf()).toBe(304);

    await act(async () => { sep.dispatchEvent(keyEvt("ArrowLeft")); });
    expect(sizeOf()).toBe(288);

    // Perpendicular arrows are ignored.
    await act(async () => { sep.dispatchEvent(keyEvt("ArrowUp")); sep.dispatchEvent(keyEvt("ArrowDown")); });
    expect(sizeOf()).toBe(288);

    // Home resets to defaultSize and clears storage.
    await act(async () => { sep.dispatchEvent(keyEvt("Home")); });
    expect(sizeOf()).toBe(240);
    expect(localStorage.getItem("helm.pane.kb-v-end")).toBeNull();

    // Double-click resets after a keyboard resize (including fallback to onResize(defaultSize) when onReset is omitted).
    const noReset = await dom.mount(
      <PaneHarness storageKey="kb-no-reset" defaultSize={240} min={180} max={360} orientation="vertical" edge="start" passReset={false} />,
    );
    const startSep = noReset.container.querySelector<HTMLElement>('[role="separator"]')!;
    const startSize = () => Number(noReset.container.querySelector("[data-pane-root]")!.getAttribute("data-size"));

    // For edge='start', ArrowLeft grows the right rail (+16) and ArrowRight shrinks it (-48 with Shift).
    await act(async () => { startSep.dispatchEvent(keyEvt("ArrowLeft")); });
    expect(startSize()).toBe(256);
    await act(async () => { startSep.dispatchEvent(keyEvt("ArrowRight", { shiftKey: true })); });
    expect(startSize()).toBe(208);

    await act(async () => { startSep.dispatchEvent(mouseEvt("dblclick")); });
    expect(startSize()).toBe(240);

    // Horizontal keyboard navigation (ArrowDown / ArrowUp / Shift / Home).
    const hEnd = await dom.mount(
      <PaneHarness storageKey="kb-h-end" defaultSize={280} min={120} max={560} orientation="horizontal" edge="end" />,
    );
    const hSep = hEnd.container.querySelector<HTMLElement>('[role="separator"]')!;
    const hSize = () => Number(hEnd.container.querySelector("[data-pane-root]")!.getAttribute("data-size"));

    await act(async () => { hSep.dispatchEvent(keyEvt("ArrowDown")); });
    expect(hSize()).toBe(296);
    await act(async () => { hSep.dispatchEvent(keyEvt("ArrowUp", { shiftKey: true })); });
    expect(hSize()).toBe(248);
    await act(async () => { hSep.dispatchEvent(keyEvt("ArrowLeft")); });
    expect(hSize()).toBe(248);
    await act(async () => { hSep.dispatchEvent(keyEvt("Home")); });
    expect(hSize()).toBe(280);
  });
});

describe("ResizeHandle mounted across desktop surfaces", () => {
  const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
  const taskId = newId("task") as TaskId;
  const threadId = newId("thread") as ThreadId;
  const thread = {
    id: threadId,
    roleId: role.id,
    kind: "task_thread",
    taskId,
    title: "T-88: Resizable panes",
    status: "active",
    autoArchiveOnTaskLand: false,
    unreadCount: 0,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  } as Thread;
  const task = {
    id: taskId,
    key: "T-88",
    title: "Make every pane resizable",
    description: "Verify handles mount and drag cleanly.",
    status: "working",
    priority: "high",
    labels: [],
    ownerRoleId: role.id,
    threadId,
    createdBy: "owner",
    createdAt: nowIso(),
    updatedAt: nowIso(),
  } as unknown as Task;

  function seedTaskStore() {
    const patch: Partial<HelmState> = {
      mode: "live",
      roles: [role],
      defaultRoleId: role.id,
      threads: [thread],
      tasks: [task],
      messages: { [threadId]: [] },
      messageCursors: {},
      breadcrumbs: { [taskId]: [] },
      call: (async (method: string) => {
        if (method === "tasks.get") return { task, breadcrumbs: [] };
        return {};
      }) as HelmState["call"],
    };
    useHelmStore.setState(patch);
    Object.assign(useHelmStore.getInitialState(), patch);
  }

  test("TaskDetailDrawer mounts outer sheet width handle and right Properties rail handle and updates widths on drag", async () => {
    seedTaskStore();
    const ssrHtml = renderToStaticMarkup(
      <TaskDetailDrawer id={taskId} initial={task} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />,
    );
    expect(ssrHtml).toContain("width:min(1080px, calc(100% - 36px))");
    expect(ssrHtml).toContain("width:296px");

    const view = await dom.mount(
      <TaskDetailDrawer id={taskId} initial={task} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />,
    );

    const handles = [...view.container.querySelectorAll<HTMLElement>('[role="separator"]')];
    expect(handles.map((el) => el.getAttribute("aria-label"))).toEqual([
      "Resize task sheet",
      "Resize task properties panel",
    ]);

    const [sheetHandle, railHandle] = handles as [HTMLElement, HTMLElement];
    const rail = view.container.querySelector<HTMLElement>("aside")!;
    expect(sheetHandle.getAttribute("aria-valuenow")).toBe("1080");
    expect(rail.style.width).toBe("296px");

    // Drag task sheet left edge leftward (-100px) -> grows from 1080px to 1180px.
    await act(async () => {
      sheetHandle.dispatchEvent(pointerEvt("pointerdown", { clientX: 500, pointerId: 10 }));
      window.dispatchEvent(pointerEvt("pointermove", { clientX: 400, pointerId: 10 }));
      window.dispatchEvent(pointerEvt("pointerup", { clientX: 400, pointerId: 10 }));
    });
    expect(sheetHandle.getAttribute("aria-valuenow")).toBe("1180");
    expect(localStorage.getItem("helm.pane.task-sheet-width")).toBe("1180");

    // Drag Properties rail divider leftward (-60px) -> grows from 296px to 356px.
    await act(async () => {
      railHandle.dispatchEvent(pointerEvt("pointerdown", { clientX: 900, pointerId: 11 }));
      window.dispatchEvent(pointerEvt("pointermove", { clientX: 840, pointerId: 11 }));
      window.dispatchEvent(pointerEvt("pointerup", { clientX: 840, pointerId: 11 }));
    });
    expect(rail.style.width).toBe("356px");
    expect(localStorage.getItem("helm.pane.task-sheet-rail")).toBe("356");
  });

  test("TaskTopPanel mounts horizontal bottom ResizeHandle replacing fixed 38vh max-height", async () => {
    seedTaskStore();
    const view = await dom.mount(
      <TaskTopPanel id={taskId} initial={task} onCollapse={() => {}} onOpenSheet={() => {}} onOpenBoard={() => {}} />,
    );

    const scroll = view.container.querySelector<HTMLElement>("[data-task-top-scroll]")!;
    const handle = view.container.querySelector<HTMLElement>('[role="separator"][data-resize-handle="horizontal"]')!;
    expect(handle).toBeTruthy();
    expect(handle.getAttribute("aria-valuenow")).toBe("280");
    expect(scroll.className).not.toContain("max-h-[38vh]");
    expect(scroll.style.maxHeight).toBe("280px");

    await act(async () => {
      handle.dispatchEvent(pointerEvt("pointerdown", { clientY: 320, pointerId: 12 }));
      window.dispatchEvent(pointerEvt("pointermove", { clientY: 400, pointerId: 12 }));
      window.dispatchEvent(pointerEvt("pointerup", { clientY: 400, pointerId: 12 }));
    });
    expect(scroll.style.maxHeight).toBe("360px");
    expect(localStorage.getItem("helm.pane.task-top-panel")).toBe("360");
  });

  test("TaskTopPanel in right-sidebar mode mounts vertical ResizeHandle persisted independently under helm.pane.task-side-panel", async () => {
    seedTaskStore();
    const view = await dom.mount(
      <TaskTopPanel id={taskId} initial={task} placement="right" onTogglePlacement={() => {}} onCollapse={() => {}} onOpenSheet={() => {}} onOpenBoard={() => {}} />,
    );

    const panel = view.container.querySelector<HTMLElement>(`[data-task-side-panel="${taskId}"]`)!;
    const handle = view.container.querySelector<HTMLElement>('[role="separator"][data-resize-handle="vertical"]')!;
    expect(panel).toBeTruthy();
    expect(handle).toBeTruthy();
    expect(handle.getAttribute("aria-label")).toBe("Resize task sidebar width");
    expect(handle.getAttribute("aria-valuenow")).toBe("380");
    expect(panel.style.width).toBe("380px");
    expect(panel.style.maxWidth).toBe("48%");

    // Drag left edge leftward (-60px) -> grows from 380px to 440px.
    await act(async () => {
      handle.dispatchEvent(pointerEvt("pointerdown", { clientX: 800, pointerId: 13 }));
      window.dispatchEvent(pointerEvt("pointermove", { clientX: 740, pointerId: 13 }));
      window.dispatchEvent(pointerEvt("pointerup", { clientX: 740, pointerId: 13 }));
    });
    expect(panel.style.width).toBe("440px");
    expect(localStorage.getItem("helm.pane.task-side-panel")).toBe("440");
    expect(localStorage.getItem("helm.pane.task-top-panel")).toBeNull();
  });

  test("SettingsLayout mounts vertical ResizeHandle for left settings nav rail and updates width", async () => {
    const view = await dom.mount(<SettingsLayout tab="general" onSelect={() => {}} />);

    const nav = view.container.querySelector<HTMLElement>('nav[aria-label="Settings"]')!;
    const handle = view.container.querySelector<HTMLElement>('[role="separator"][data-resize-handle="vertical"]')!;
    expect(handle).toBeTruthy();
    expect(handle.getAttribute("aria-label")).toBe("Resize settings navigation");
    expect(handle.getAttribute("aria-valuenow")).toBe("204");
    expect(nav.style.getPropertyValue("--pane-w")).toBe("204px");

    await act(async () => {
      handle.dispatchEvent(keyEvt("ArrowRight", { shiftKey: true }));
    });
    expect(nav.style.getPropertyValue("--pane-w")).toBe("252px");
    expect(localStorage.getItem("helm.pane.settings-nav")).toBe("252");
  });

  test("AutomationsWorkspace and BrowserSidePanel mount vertical ResizeHandles and resize cleanly", async () => {
    const manifest = AutomationManifestSchema.parse({ id: "nightly", name: "Nightly check", kind: "headless" });
    const summary: AutomationSummary = { manifest, lastRunAt: null, lastRunStatus: null, recentNPlusOneCount: 0, recentErrorCount: 0 };
    const source = AutomationSourceSchema.parse({ manifest, code: "export default {}" });

    const autoView = await dom.mount(
      <AutomationsWorkspace
        kind="headless"
        api={{} as HubAutomationsApi}
        initial={{ automations: [summary], selectedId: "nightly", detail: { source, summary } }}
      />,
    );
    const autoList = autoView.container.querySelector<HTMLElement>('aside[aria-label="Automations"]')!;
    const autoHandle = autoView.container.querySelector<HTMLElement>('[role="separator"][data-resize-handle="vertical"]')!;
    expect(autoHandle.getAttribute("aria-label")).toBe("Resize Automations list");
    expect(autoList.style.getPropertyValue("--pane-w")).toBe("280px");
    await act(async () => {
      autoHandle.dispatchEvent(pointerEvt("pointerdown", { clientX: 280, pointerId: 13 }));
      window.dispatchEvent(pointerEvt("pointermove", { clientX: 340, pointerId: 13 }));
      window.dispatchEvent(pointerEvt("pointerup", { clientX: 340, pointerId: 13 }));
    });
    expect(autoList.style.getPropertyValue("--pane-w")).toBe("340px");
    expect(localStorage.getItem("helm.pane.automations-list")).toBe("340");

    const patch: Partial<HelmState> = { browserPanel: "history", browserDownloads: [], browserExtensions: [] };
    useHelmStore.setState(patch);
    Object.assign(useHelmStore.getInitialState(), patch);
    const browserView = await dom.mount(<BrowserSidePanel onOpenUrl={() => {}} />);
    const panel = browserView.container.querySelector<HTMLElement>('[data-browser-panel="history"]')!;
    const panelHandle = browserView.container.querySelector<HTMLElement>('[role="separator"][data-resize-handle="vertical"]')!;
    expect(panelHandle.getAttribute("aria-label")).toBe("Resize browser side panel");
    expect(panel.style.width).toBe("320px");
    await act(async () => {
      panelHandle.dispatchEvent(pointerEvt("pointerdown", { clientX: 900, pointerId: 14 }));
      window.dispatchEvent(pointerEvt("pointermove", { clientX: 820, pointerId: 14 }));
      window.dispatchEvent(pointerEvt("pointerup", { clientX: 820, pointerId: 14 }));
    });
    expect(panel.style.width).toBe("400px");
    expect(localStorage.getItem("helm.pane.browser-side-panel")).toBe("400");
  });
});
