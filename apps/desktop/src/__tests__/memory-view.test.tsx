import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Matter, Project } from "@helm/protocol";
import { deriveActivityView } from "../lib/activity-tracker";
import { applyEvent, useHelmStore, type HelmState } from "../store/useHelmStore";
import { CopyProblem, MemoryView, visibleMatters } from "../views/MemoryView";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();

const iso = (minute: number) => new Date(Date.parse("2026-12-01T00:00:00.000Z") + minute * 60_000).toISOString();
const matter = (id: string, title: string, summary: string, minute: number, extra: Partial<Matter> = {}): Matter => ({
  id: id as Matter["id"], title, summary, firstOccurredAt: iso(0), lastOccurredAt: iso(minute), lockVersion: 0, searchRevision: 0,
  createdAt: iso(0), updatedAt: iso(minute), associations: [], eventCount: 2, ...extra,
});
const project = { id: "prj_01J00000000000000000000000", name: "Billing", slug: "billing", color: "blue", createdAt: iso(0), updatedAt: iso(0) } as unknown as Project;

describe("MemoryView (Matters)", () => {
  test("visibleMatters: newest activity first, archived only on request", () => {
    const list = [matter("mtr_a", "A", "a", 1), matter("mtr_b", "B", "b", 5), matter("mtr_c", "C", "c", 3, { archivedAt: iso(4) })];
    expect(visibleMatters(list, false).map((m) => m.id)).toEqual(["mtr_b", "mtr_a"]);
    expect(visibleMatters(list, true).map((m) => m.id)).toEqual(["mtr_b", "mtr_c", "mtr_a"]);
  });

  test("renders title + one-line summary + associations, with New / search controls", () => {
    renderState({
      projects: [project],
      matters: [
        matter("mtr_1", "Refund policy", "Refunds within 30 days only", 10, {
          associations: [
            { id: "medg_1", matterId: "mtr_1", entityType: "project", entityId: project.id, state: "confirmed", origin: "source_fact", createdAt: iso(0) },
            { id: "medg_2", matterId: "mtr_1", entityType: "person", entityId: "dana", state: "tentative", origin: "model_inference", createdAt: iso(0) },
          ] as Matter["associations"],
        }),
        matter("mtr_2", "Old vendor", "Archived one", 20, { archivedAt: iso(21) }),
      ],
    });
    const html = renderToStaticMarkup(<MemoryView />);
    expect(html).toContain("Refund policy");
    expect(html).toContain("Refunds within 30 days only");
    expect(html).toContain("Project: Billing");
    expect(html).toContain("Person: dana?");
    expect(html).toContain("2 entries");
    expect(html).toContain("New memory");
    expect(html).toContain('aria-label="Search memory"');
    expect(html).toContain("1 memory");
    expect(html).not.toContain("Old vendor");
  });

  test("empty state explains background memory and explicit remember", () => {
    renderState({ matters: [] });
    const html = renderToStaticMarkup(<MemoryView />);
    expect(html).toContain("Nothing remembered yet");
    expect(html).toContain("remember this");
  });

  test("says when older memory could not be copied, and why", () => {
    const html = renderToStaticMarkup(<CopyProblem issue={{ kind: "memory_copy_failed", target: "Memory", message: "Helm could not copy everything.", cause: "disk full" }} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Helm could not copy everything.");
    expect(html).toContain("disk full");
  });

  test("memory.matter.updated stream events upsert into the store", () => {
    const state = useHelmStore.getState();
    const first = applyEvent(state, { type: "memory.matter.updated", matter: matter("mtr_x", "X", "x", 1) });
    expect(first.matters?.map((m) => m.id)).toEqual(["mtr_x"]);
    const next = applyEvent({ ...state, ...first } as HelmState, { type: "memory.matter.updated", matter: matter("mtr_x", "X2", "x", 2, { lockVersion: 1 }) });
    expect(next.matters).toHaveLength(1);
    expect(next.matters?.[0]).toMatchObject({ title: "X2", lockVersion: 1 });
  });

  test("embedded mode omits outer ViewHeader while keeping search and New memory controls", () => {
    renderState({ matters: [matter("mtr_1", "Refund policy", "Refunds within 30 days only", 10)] });
    const html = renderToStaticMarkup(<MemoryView embedded />);
    expect(html).toContain('data-memory-embedded="true"');
    expect(html).not.toContain("<header");
    expect(html).toContain("Refund policy");
    expect(html).toContain("New memory");
    expect(html).toContain("Show archived");
    expect(html).toContain('aria-label="Search memory"');
  });

  test("openMatter and navigate('memory') redirect to Settings → Memory with matter entity link", () => {
    useHelmStore.getState().openMatter("mtr_42");
    expect(useHelmStore.getState()).toMatchObject({
      section: "settings",
      settingsTab: "memory",
      memoryEntity: "mtr_42",
      entityLink: { kind: "matter", id: "mtr_42" },
    });
    useHelmStore.getState().navigate("board");
    useHelmStore.getState().navigate("memory");
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "memory" });
    expect(deriveActivityView(useHelmStore.getState())).toMatchObject({ kind: "settings", section: "settings", title: "Settings", subtitle: "Memory" });
  });
});
