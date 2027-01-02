import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createElement } from "react";
import { openScreen } from "./helpers/screen";
import { resetNative, routeParams } from "./helpers/native-mocks";
import { FakeSocket, healthFixture, installRpc } from "./helpers/fixtures";
import type { AppDoc, AppSummary, AppVersionSummaryDto, PageId } from "@helm/protocol";

interface LiveAppComputer {
  laundry: {
    baseUrl: string;
    sideEffects: Array<{ tool: string; args: Record<string, unknown> }>;
    calls: Array<{ tool: string; args: Record<string, unknown>; applied: boolean }>;
  };
  saveApp(doc: AppDoc, words?: string): { summary: AppSummary; doc: AppDoc; version: AppVersionSummaryDto };
  dispatchRpc(method: string, params: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

const HARNESS_MODULE = "../../../../packages/daemon/src/__tests__/fixtures/apps-live-harness";
const { createLiveAppComputer, buildAllPartsLaundryApp } = (await import(HARNESS_MODULE)) as {
  createLiveAppComputer(opts?: { orderCount?: number; driverCount?: number; registerAsCompany?: boolean }): LiveAppComputer;
  buildAllPartsLaundryApp(laundryBaseUrl: string): AppDoc;
};

setDefaultTimeout(20_000);

const { default: AppInUseScreen } = await import("../../app/app/[id]");
const { pod } = await import("../lib/helm");

const originalSocket = globalThis.WebSocket;
let screen: Awaited<ReturnType<typeof openScreen>> | undefined;
let rpc: ReturnType<typeof installRpc> | undefined;
let computer: LiveAppComputer | undefined;

beforeEach(() => {
  resetNative();
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});

afterEach(async () => {
  await screen?.close();
  screen = undefined;
  rpc?.restore();
  rpc = undefined;
  computer?.close();
  computer = undefined;
  globalThis.WebSocket = originalSocket;
});

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe("Phone real-stack press-everything harness (real AppInUseScreen + real computer + real laundry server)", () => {
  test("presses every part type on phone and checks real server effects", async () => {
    computer = createLiveAppComputer({ orderCount: 25, driverCount: 6 });
    const doc = buildAllPartsLaundryApp(computer.laundry.baseUrl);
    const saved = computer.saveApp(doc, "Initial phone laundry app");

    rpc = installRpc({
      "system.health": () => healthFixture(),
      "apps.get": (p) => computer!.dispatchRpc("apps.get", p as Record<string, unknown>),
      "apps.page": (p) => computer!.dispatchRpc("apps.page", p as Record<string, unknown>),
      "apps.action": (p) => computer!.dispatchRpc("apps.action", p as Record<string, unknown>),
      "apps.recordHistory": (p) => computer!.dispatchRpc("apps.recordHistory", p as Record<string, unknown>),
      "apps.recordComments": (p) => computer!.dispatchRpc("apps.recordComments", p as Record<string, unknown>),
      "apps.autoPage": (p) => computer!.dispatchRpc("apps.autoPage", p as Record<string, unknown>),
      "apps.edit": (p) => computer!.dispatchRpc("apps.edit", p as Record<string, unknown>),
      "apps.undo": (p) => computer!.dispatchRpc("apps.undo", p as Record<string, unknown>),
      "apps.history": (p) => computer!.dispatchRpc("apps.history", p as Record<string, unknown>),
      "apps.bindSlot": (p) => computer!.dispatchRpc("apps.bindSlot", p as Record<string, unknown>),
      "apps.flagIssue": (p) => computer!.dispatchRpc("apps.flagIssue", p as Record<string, unknown>),
    });

    await pod.addPod("https://helm.example", "tok_live_phone");
    pod.start();
    await waitFor(() => pod.getSnapshot().state === "online", "phone pod online");

    routeParams.id = saved.doc.id;
    screen = await openScreen(createElement(AppInUseScreen));

    // 1. Wait for live page data from real computer + laundry server.
    await waitFor(
      () => screen!.text().includes("LD-100001") && screen!.text().includes("Total orders"),
      "initial phone orders & stats",
    );

    // 2. Press ROW BUTTON ("Mark ready") -> mobile ConfirmActionSheet -> real orders_mark_ready!
    const beforeReady = computer.laundry.sideEffects.filter((e) => e.tool === "orders_mark_ready").length;
    const markReadyButtons = screen.labelled("Mark ready");
    expect(markReadyButtons.length).toBeGreaterThan(0);
    // Conditional visibility: ready/delivered/cancelled rows do NOT show "Mark ready".
    expect(markReadyButtons.length).toBeLessThan(10);
    markReadyButtons[0]!.press!();
    await waitFor(() => screen!.text().includes("orders_mark_ready"), "phone confirm sheet with tool summary");
    screen.labelled("Mark ready").at(-1)!.press!();
    await waitFor(
      () => computer!.laundry.sideEffects.filter((e) => e.tool === "orders_mark_ready").length === beforeReady + 1,
      "real orders_mark_ready from phone row button",
    );

    // 3. FILTER (search input + submit) -> real filtered result!
    const searchInput = screen.labelled("Search orders")[0] ?? screen.labelled("Search Search orders")[0];
    expect(searchInput).toBeTruthy();
    // "Search" pressed right after the last letter, before the screen is drawn again.
    searchInput!.type!("LD-100004");
    searchInput!.submit?.();
    await waitFor(
      () => screen!.text().includes("LD-100004") && !screen!.text().includes("LD-100001"),
      "phone filtered order LD-100004",
    );
    searchInput!.type!("");
    await new Promise((r) => setTimeout(r, 10));
    searchInput!.submit?.();
    await waitFor(() => screen!.text().includes("LD-100001"), "phone cleared filter");

    // 4. SORT (open Sort sheet and sort by Bags)
    const sortBtn = screen.labelled("Sort")[0] ?? screen.labelled("Sort", "▾")[0];
    if (sortBtn) {
      sortBtn.press!();
      await waitFor(() => screen!.labelled("Bags").length > 0, "phone sort sheet options");
      screen.labelled("Bags").at(-1)!.press!();
      await new Promise((r) => setTimeout(r, 80));
    }

    // 5. PAGE CHANGE (Next › -> Page 2)
    const nextBtn = screen.labelled("Next ›")[0]!;
    expect(nextBtn).toBeTruthy();
    nextBtn.press!();
    await waitFor(() => screen!.text().includes("Page 2"), "phone page 2");
    screen.labelled("‹ Previous")[0]!.press!();
    await waitFor(() => screen!.text().includes("Page 1"), "phone back to page 1");

    // 6. TAB switch -> FORM submit -> real orders_create!
    screen.labelled("New order")[0]!.press!();
    await waitFor(() => screen!.text().includes("Create Laundry Order"), "phone form in New order tab");
    const addrInput = screen.labelled("Pickup address")[0]!;
    addrInput.type!("777 Cedar Grove, Eastside");
    await new Promise((r) => setTimeout(r, 20));
    const beforeCreate = computer.laundry.sideEffects.filter((e) => e.tool === "orders_create").length;
    screen.labelled("Create order")[0]!.press!();
    await waitFor(() => screen!.text().includes("orders_create"), "phone form confirm sheet");
    screen.labelled("Create order").at(-1)!.press!();
    await waitFor(
      () => computer!.laundry.sideEffects.filter((e) => e.tool === "orders_create").length === beforeCreate + 1,
      "real orders_create from phone form",
    );

    // 7. TAB switch -> WIDGET tool button + LINK button to Drivers!
    screen.labelled("Quick tools")[0]!.press!();
    await waitFor(() => screen!.text().includes("Send test SMS"), "phone Quick tools tab");
    const beforeSms = computer.laundry.sideEffects.filter((e) => e.tool === "orders_send_sms").length;
    screen.labelled("Send test SMS")[0]!.press!();
    await waitFor(() => screen!.text().includes("orders_send_sms"), "phone widget confirm sheet");
    screen.labelled("Send SMS").at(-1)!.press!();
    await waitFor(
      () => computer!.laundry.sideEffects.filter((e) => e.tool === "orders_send_sms").length === beforeSms + 1,
      "real orders_send_sms from phone widget",
    );

    const openDriversBtn = screen.labelled("Open Drivers")[0] ?? screen.labelled("Open Drivers", "→")[0];
    expect(openDriversBtn).toBeTruthy();
    openDriversBtn!.press!();
    await waitFor(() => screen!.text().includes("Drivers") && screen!.text().includes("Vehicle"), "phone Drivers page via link");

    // 8. Go back to Orders -> tap a ROW -> open Order Details with real recordId!
    screen.labelled("Back")[0]!.press!();
    await waitFor(() => screen!.labelled("Orders").length > 0, "back on Orders page");
    screen.labelled("Orders")[0]!.press!();
    await waitFor(() => screen!.text().includes("LD-100002"), "Orders tab visible");

    const allPressables = [...document.querySelectorAll<HTMLElement & { press?: () => void }>('[data-view="Pressable"]')];
    const rowCard = allPressables.find(
      (n) => typeof n.press === "function" && n.textContent?.includes("LD-100002") && !n.textContent?.includes("LD-100001"),
    );
    expect(rowCard).toBeTruthy();
    rowCard!.press!();
    await waitFor(
      () => screen!.text().includes("Order Details") && screen!.text().includes("Message customer"),
      "phone Order Details loaded with bottom bar actions",
    );
    await waitFor(
      () => screen!.text().includes("created"),
      "phone Order Details loads real History of opened order",
    );
    expect(screen!.text()).not.toContain("Open a record to see its history.");
    expect(screen!.text()).not.toContain("Open a record to see comments.");

    // 9. Press DETAIL ACTION ("Message customer") in bottom bar -> confirm -> real orders_send_sms!
    const beforeDetailSms = computer.laundry.sideEffects.filter((e) => e.tool === "orders_send_sms").length;
    screen.labelled("Message customer")[0]!.press!();
    await waitFor(() => screen!.text().includes("orders_send_sms"), "phone detail action confirm sheet");
    screen.labelled("Send message").at(-1)!.press!();
    await waitFor(
      () => computer!.laundry.sideEffects.filter((e) => e.tool === "orders_send_sms").length === beforeDetailSms + 1,
      "real orders_send_sms from phone detail action",
    );

    // 10. COMMENT via light confirmation ("Send comment to Suds & Fold" -> NO second dialog, real record_comment_add!).
    const commentInput = screen.labelled("Add comment")[0]!;
    expect(commentInput).toBeTruthy();
    commentInput.type!("Left bags by the side porch.");
    await new Promise((r) => setTimeout(r, 20));
    const sendCommentBtn = screen.labelled("Send comment to Suds & Fold")[0]!;
    expect(sendCommentBtn).toBeTruthy();
    const beforeComment = computer.laundry.calls.filter((c) => c.tool === "record_comment_add" && c.applied).length;
    sendCommentBtn.press!();
    await waitFor(
      () =>
        computer!.laundry.calls.filter((c) => c.tool === "record_comment_add" && c.applied).length === beforeComment + 1 &&
        screen!.text().includes("Left bags by the side porch."),
      "real record_comment_add from phone with no second dialog",
    );

    // 11. UNDO via real store RPC -> real document reverts!
    const edited = (await computer.dispatchRpc("apps.edit", {
      appId: saved.doc.id,
      baseRevision: saved.doc.revision,
      ops: [{ op: "updatePage", pageId: "pg_drivrs01" as PageId, name: "Couriers" }],
      words: "Renamed Drivers to Couriers",
    })) as { doc: typeof saved.doc };
    expect(edited.doc.pages["pg_drivrs01" as PageId]?.name).toBe("Couriers");
    const undone = (await computer.dispatchRpc("apps.undo", { appId: saved.doc.id })) as { doc: typeof saved.doc };
    expect(undone.doc.pages["pg_drivrs01" as PageId]?.name).toBe("Drivers");
  });
});
