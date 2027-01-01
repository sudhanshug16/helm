import "./helpers/local-storage";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import {
  appActionId,
  type AppDoc,
  type AppSummary,
  type AppVersionSummaryDto,
  type ComponentId,
  type PageId,
} from "@helm/protocol";
import type { AppsApi } from "../lib/helm-client";
import { AppShell } from "../views/apps/AppShell";
import { installDom, press, type, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

interface LiveAppComputer {
  laundry: {
    baseUrl: string;
    sideEffects: Array<{ tool: string; args: Record<string, unknown> }>;
    calls: Array<{ tool: string; args: Record<string, unknown>; applied: boolean }>;
    setFailTool(toolName: string, message: string | null): void;
  };
  appsApi: AppsApi;
  nowMs(): number;
  advanceMs(ms: number): void;
  saveApp(doc: AppDoc, words?: string): { summary: AppSummary; doc: AppDoc; version: AppVersionSummaryDto };
  close(): void;
}

const HARNESS_MODULE = "../../../../packages/daemon/src/__tests__/fixtures/apps-live-harness";
const { createLiveAppComputer, buildAllPartsLaundryApp } = (await import(HARNESS_MODULE)) as {
  createLiveAppComputer(opts?: { orderCount?: number; driverCount?: number; registerAsCompany?: boolean }): LiveAppComputer;
  buildAllPartsLaundryApp(laundryBaseUrl: string): AppDoc;
};

storeHarness();

let dom: TestDom;
const computers: LiveAppComputer[] = [];

beforeAll(async () => {
  dom = await installDom();
});

afterEach(async () => {
  await dom.cleanup();
  for (const c of computers.splice(0)) c.close();
});

afterAll(async () => {
  await dom.restore();
});

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function clickEl(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click();
    await new Promise((r) => setTimeout(r, 20));
  });
}

describe("Desktop real-stack press-everything harness (real AppShell + real computer + real laundry server)", () => {
  test("presses every part type and checks the real effect on the server and store", async () => {
    const computer = createLiveAppComputer({ orderCount: 25, driverCount: 6 });
    computers.push(computer);

    const doc = buildAllPartsLaundryApp(computer.laundry.baseUrl);
    const saved = computer.saveApp(doc, "Initial laundry desk");

    const view = await dom.mount(
      <AppShell
        api={computer.appsApi as unknown as AppsApi}
        initialSummary={saved.summary}
        initialDoc={saved.doc}
        initialVersionId={saved.version.id}
        now={computer.nowMs()}
        onBack={() => {}}
        onDeleted={() => {}}
        onChanged={() => {}}
      />,
    );

    const el = view.container;

    // 1. Wait for live page data from real computer + laundry server.
    await waitFor(
      () => el.textContent?.includes("LD-100001") === true && el.textContent?.includes("25") === true,
      "initial orders and stats to load",
    );

    // Status badges inside the table all start with a capital letter (#20).
    const tbodyText = el.querySelector("tbody")?.textContent ?? "";
    expect(tbodyText).toContain("Picked up");
    expect(tbodyText).toContain("Washing");
    expect(tbodyText).toContain("Ready");
    expect(tbodyText).toContain("Delivered");
    expect(tbodyText).toContain("Standard");
    expect(tbodyText).not.toMatch(/\bwashing\b|\bdelivered\b|\bstandard\b/);

    // 2. Row button visibility condition (#22): "Mark ready" is shown on Washing/Picked up rows
    //    and hidden on Ready/Delivered/Cancelled rows, AND rendered quietly (never btn-primary).
    const rows = [...el.querySelectorAll<HTMLTableRowElement>("tbody tr[data-row-key]")];
    expect(rows.length).toBe(10);
    const pickedUpRow = rows.find((r) => r.textContent?.includes("Picked up"))!;
    const deliveredRow = rows.find((r) => r.textContent?.includes("Delivered"))!;
    const readyRow = rows.find((r) => r.textContent?.includes("Ready") && !r.textContent?.includes("Mark ready"))!;
    expect(pickedUpRow).toBeTruthy();
    expect(deliveredRow).toBeTruthy();
    expect(readyRow).toBeTruthy();
    const rowBtn = pickedUpRow.querySelector<HTMLButtonElement>("[data-row-button]")!;
    expect(rowBtn).toBeTruthy();
    expect(rowBtn.className).not.toContain("btn-primary");
    expect(deliveredRow.querySelector("[data-row-button]")).toBeNull();
    expect(readyRow.querySelector("[data-row-button]")).toBeNull();

    // 3. Press ROW BUTTON ("Mark ready") -> confirm dialog with unforgeable summary -> real side effect!
    const beforeReady = computer.laundry.sideEffects.filter((e) => e.tool === "orders_mark_ready").length;
    await clickEl(rowBtn);
    await waitFor(() => Boolean(document.querySelector('[role="dialog"]')), "confirm dialog for row button");
    const confirmDialog = document.querySelector('[role="dialog"]')!;
    expect(confirmDialog.textContent).toContain("orders_mark_ready");
    const confirmBtn = [...confirmDialog.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Mark ready",
    )!;
    await clickEl(confirmBtn);
    await waitFor(
      () => computer.laundry.sideEffects.filter((e) => e.tool === "orders_mark_ready").length === beforeReady + 1,
      "real orders_mark_ready side effect",
    );

    // 4. FILTER (search text + status select) -> real server-side filter!
    const searchInput = el.querySelector<HTMLInputElement>('input[aria-label="Search orders"]')!;
    expect(searchInput).toBeTruthy();
    await type(searchInput, "LD-100004");
    await waitFor(
      () => {
        const curRows = [...el.querySelectorAll("tbody tr[data-row-key]")];
        return curRows.length === 1 && (curRows[0]?.textContent?.includes("LD-100004") ?? false);
      },
      "filtered single order LD-100004",
    );
    // Clear search via the single custom clear button
    const clearSearchBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Clear Search orders"]')!;
    await clickEl(clearSearchBtn);
    await waitFor(() => el.querySelectorAll("tbody tr[data-row-key]").length === 10, "cleared filter back to 10 rows");

    // 5. SORT (click Bags column sort header) -> real server-side sort!
    const bagsSortBtn = [...el.querySelectorAll<HTMLButtonElement>("thead th button")].find((b) =>
      b.textContent?.includes("Bags"),
    )!;
    expect(bagsSortBtn).toBeTruthy();
    await clickEl(bagsSortBtn);
    await waitFor(
      () => el.querySelector('thead th[aria-sort="ascending"], thead th[aria-sort="descending"]') !== null,
      "sorted table header state",
    );

    // 6. PAGE CHANGE (click Next -> page 2) -> real page 2 rows!
    const nextPageBtn = [...el.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Next",
    )!;
    expect(nextPageBtn).toBeTruthy();
    await clickEl(nextPageBtn);
    await waitFor(() => el.textContent?.includes("Page 2") === true, "page 2 indicator");
    const prevPageBtn = [...el.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Previous",
    )!;
    await clickEl(prevPageBtn);
    await waitFor(() => el.textContent?.includes("Page 1") === true, "back to page 1");

    // 7. SELECTION + BATCH ACTION -> select first eligible checkbox, click batch button, confirm!
    const checkboxes = [...el.querySelectorAll<HTMLInputElement>('tbody input[type="checkbox"]:not(:disabled)')];
    expect(checkboxes.length).toBeGreaterThan(0);
    await clickEl(checkboxes[0]!);
    await waitFor(() => el.textContent?.includes("Assign Driver #1") === true, "batch selection bar");
    const batchBtn = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Assign Driver #1"),
    )!;
    const beforeBatch = computer.laundry.sideEffects.filter((e) => e.tool === "orders_batch_assign").length;
    await clickEl(batchBtn);
    await waitFor(() => Boolean(document.querySelector('[role="dialog"]')), "batch confirm dialog");
    const confirmBatchBtn = [...document.querySelector('[role="dialog"]')!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Assign driver",
    )!;
    await clickEl(confirmBatchBtn);
    await waitFor(
      () => computer.laundry.sideEffects.filter((e) => e.tool === "orders_batch_assign").length === beforeBatch + 1,
      "real orders_batch_assign side effect",
    );

    // 8. TAB switch -> FORM submit -> real orders_create side effect!
    const newOrderTab = [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (t) => t.textContent?.trim() === "New order",
    )!;
    await clickEl(newOrderTab);
    await waitFor(() => Boolean(el.querySelector('form[data-app-part="form"]')), "form part inside New order tab");
    const addrInput = el.querySelector<HTMLInputElement>('input[placeholder="450 Maple Ave"]')!;
    await type(addrInput, "901 Pine Terrace, Midtown");
    const createBtn = [...el.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Create order",
    )!;
    const beforeCreate = computer.laundry.sideEffects.filter((e) => e.tool === "orders_create").length;
    await clickEl(createBtn);
    await waitFor(() => Boolean(document.querySelector('[role="dialog"]')), "form confirm dialog");
    const confirmCreateBtn = [...document.querySelector('[role="dialog"]')!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Create order",
    )!;
    await clickEl(confirmCreateBtn);
    await waitFor(
      () => computer.laundry.sideEffects.filter((e) => e.tool === "orders_create").length === beforeCreate + 1,
      "real orders_create side effect",
    );

    // 9. TAB switch -> WIDGET tool button + LINK button -> page switch to Drivers!
    const toolsTab = [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (t) => t.textContent?.trim() === "Quick tools",
    )!;
    await clickEl(toolsTab);
    await waitFor(() => el.textContent?.includes("Send test SMS") === true, "Quick tools tab content");

    const smsWidgetBtn = [...el.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Send test SMS",
    )!;
    const beforeSms = computer.laundry.sideEffects.filter((e) => e.tool === "orders_send_sms").length;
    await clickEl(smsWidgetBtn);
    await waitFor(() => Boolean(document.querySelector('[role="dialog"]')), "widget button confirm dialog");
    const confirmSmsBtn = [...document.querySelector('[role="dialog"]')!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Send SMS",
    )!;
    await clickEl(confirmSmsBtn);
    await waitFor(
      () => computer.laundry.sideEffects.filter((e) => e.tool === "orders_send_sms").length === beforeSms + 1,
      "real orders_send_sms from widget button",
    );

    const openDriversBtn = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Open Drivers"),
    )!;
    await clickEl(openDriversBtn);
    await waitFor(
      () => el.querySelector('[data-app-page-id="pg_drivrs01"]') !== null && el.textContent?.includes("Vehicle") === true,
      "Drivers page opened via widget link",
    );

    // 10. Switch back to Orders page -> ROW click opens Order Details with real recordId (Fixes #1!).
    const ordersNavBtn = [...el.querySelectorAll<HTMLButtonElement>('nav[aria-label="App pages"] button')].find(
      (b) => b.textContent?.trim() === "Orders",
    )!;
    await clickEl(ordersNavBtn);
    await waitFor(
      () => el.querySelectorAll("tbody tr[data-row-key]").length === 10,
      "Orders table restored",
    );

    // Click row 2 via keyboard Enter (exactly the persona B journey in review-first #1!)
    const targetRow = el.querySelectorAll<HTMLTableRowElement>("tbody tr[data-row-key]")[1]!;
    await press(targetRow, "Enter");
    await waitFor(
      () =>
        el.querySelector('[data-app-page-id="pg_detail01"]') !== null &&
        el.querySelector('[data-app-part="detail"]') !== null &&
        !el.textContent?.includes("Missing param"),
      "Order Details page loaded cleanly with real recordId",
    );
    expect(el.textContent).not.toContain("Missing param");
    expect(el.querySelectorAll('[role="alert"]').length).toBe(0);

    // 11. DETAIL ACTION ("Message customer") -> confirm -> real side effect!
    const msgDetailBtn = [...el.querySelectorAll<HTMLButtonElement>('[data-detail-actions] button')].find(
      (b) => b.textContent?.trim() === "Message customer",
    )!;
    expect(msgDetailBtn).toBeTruthy();
    const beforeDetailSms = computer.laundry.sideEffects.filter((e) => e.tool === "orders_send_sms").length;
    await clickEl(msgDetailBtn);
    await waitFor(() => Boolean(document.querySelector('[role="dialog"]')), "detail action confirm dialog");
    const confirmDetailBtn = [...document.querySelector('[role="dialog"]')!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Send message",
    )!;
    await clickEl(confirmDetailBtn);
    await waitFor(
      () => computer.laundry.sideEffects.filter((e) => e.tool === "orders_send_sms").length === beforeDetailSms + 1,
      "real orders_send_sms from detail action",
    );

    // 12. COMMENT via light confirmation ("Send comment to Suds & Fold" -> NO second dialog, real record_comment_add!).
    await waitFor(() => el.querySelector('textarea[aria-label="Add a comment"]') !== null, "comment composer");
    const commentBox = el.querySelector<HTMLTextAreaElement>('textarea[aria-label="Add a comment"]')!;
    await type(commentBox, "Gate code confirmed as 4812.");
    const sendCommentBtn = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Send comment to Suds & Fold"),
    )!;
    expect(sendCommentBtn).toBeTruthy();
    const beforeComment = computer.laundry.calls.filter((c) => c.tool === "record_comment_add" && c.applied).length;
    await clickEl(sendCommentBtn);
    // No second confirm dialog should appear for the native comment button!
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await waitFor(
      () =>
        computer.laundry.calls.filter((c) => c.tool === "record_comment_add" && c.applied).length === beforeComment + 1 &&
        (el.textContent?.includes("Gate code confirmed as 4812.") ?? false),
      "real record_comment_add side effect and comment rendered",
    );

    // Verify a code part STILL cannot skip confirmation even for an undoable action!
    const codeKey = appActionId({ kind: "codeAction", actionId: "act_codrdy01" })!;
    const codeCheck = await computer.appsApi.action({
      appId: saved.doc.id,
      componentId: "cmp_code0001" as ComponentId,
      actionKey: codeKey,
      actionId: "act_codrdy01",
      requestId: "req_code_must_ask",
      confirmed: false,
    });
    expect(codeCheck.status).toBe("needs_confirm");

    // 13. CHANGING mode (+ Add opaque popover #4) + EDIT + UNDO!
    const changeBtn = el.querySelector<HTMLButtonElement>("[data-change-button]")!;
    await clickEl(changeBtn);
    await waitFor(() => Boolean(el.querySelector("[data-app-editor]")), "Changing mode editor");
    const inserterBtn = el.querySelector<HTMLButtonElement>('[data-inline-inserter] button')!;
    await clickEl(inserterBtn);
    const popover = el.querySelector<HTMLElement>('[role="dialog"][aria-label="Add a part"]')!;
    expect(popover).toBeTruthy();
    expect(popover.className).toContain("bg-raised");
    expect(popover.className).toContain("border-line-2");

    // Edit via real store and undo -> real document reverts!
    const edited = await computer.appsApi.edit({
      appId: saved.doc.id,
      baseRevision: saved.doc.revision,
      ops: [{ op: "updatePage", pageId: "pg_drivrs01" as PageId, name: "Couriers" }],
      words: "Renamed Drivers to Couriers",
    });
    expect(edited.ok).toBe(true);
    if (edited.ok) {
      expect(edited.doc.pages["pg_drivrs01" as PageId]?.name).toBe("Couriers");
    }
    const undone = await computer.appsApi.undo(saved.doc.id);
    expect(undone.doc.pages["pg_drivrs01" as PageId]?.name).toBe("Drivers");
  }, 15_000);

  test("stale cached refresh shows old rows, StaleDataStrip with Ask Helm to fix it, and Saved-from header (#6)", async () => {
    const computer = createLiveAppComputer({ orderCount: 12 });
    computers.push(computer);
    const doc = buildAllPartsLaundryApp(computer.laundry.baseUrl);
    const saved = computer.saveApp(doc);

    const view = await dom.mount(
      <AppShell
        api={computer.appsApi as unknown as AppsApi}
        initialSummary={saved.summary}
        initialDoc={saved.doc}
        initialVersionId={saved.version.id}
        now={computer.nowMs()}
        onBack={() => {}}
        onDeleted={() => {}}
        onChanged={() => {}}
      />,
    );
    const el = view.container;
    await waitFor(() => el.textContent?.includes("LD-100001") === true, "warm cache load");

    // Advance clock 10 minutes, break records_query while daily_summary still responds, and click Refresh!
    computer.advanceMs(10 * 60_000);
    computer.laundry.setFailTool("records_query", "503 Service Unavailable");

    const refreshBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
    await clickEl(refreshBtn);

    await waitFor(
      () => el.querySelector("[data-stale-strip]") !== null,
      "StaleDataStrip after failed refresh",
    );
    // Old rows remain visible!
    expect(el.textContent).toContain("LD-100001");
    // Header must say "Saved from …", NOT "Updated just now"!
    const headerStamp = el.querySelector("[data-updated-stamp]")?.textContent ?? "";
    expect(headerStamp).toContain("Saved from");
    expect(headerStamp).not.toContain("Updated just now");
    expect(el.querySelector("[data-stale-strip]")?.textContent).toContain("Try again");
  }, 10_000);

  test("needs_consent shows one question on top and calm empty placeholders below with zero Sign-in buttons (#18)", async () => {
    const computer = createLiveAppComputer({ orderCount: 8, registerAsCompany: false });
    computers.push(computer);
    const doc = buildAllPartsLaundryApp(computer.laundry.baseUrl);
    const saved = computer.saveApp(doc);

    const view = await dom.mount(
      <AppShell
        api={computer.appsApi as unknown as AppsApi}
        initialSummary={saved.summary}
        initialDoc={saved.doc}
        initialVersionId={saved.version.id}
        now={computer.nowMs()}
        onBack={() => {}}
        onDeleted={() => {}}
        onChanged={() => {}}
      />,
    );
    const el = view.container;
    await waitFor(
      () => el.querySelector("[data-connection-bar]") !== null && el.querySelector("[data-part-waiting-consent]") !== null,
      "top consent question and calm placeholders below",
    );

    // One Allow button on top, zero "Sign in" buttons anywhere below!
    expect(el.querySelector("[data-connection-bar]")?.textContent).toContain("Allow");
    const signInButtons = [...el.querySelectorAll("button")].filter((b) =>
      /sign in/i.test(b.textContent ?? ""),
    );
    expect(signInButtons.length).toBe(0);
    expect(el.querySelectorAll('[data-part-error="not_signed_in"]').length).toBe(0);

    // Clicking Allow binds the slot and loads the real rows!
    const allowBtn = [...el.querySelector("[data-connection-bar]")!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.includes("Allow"),
    )!;
    await clickEl(allowBtn);
    await waitFor(() => el.textContent?.includes("LD-100001") === true, "rows load right after Allow");
  }, 10_000);
});
