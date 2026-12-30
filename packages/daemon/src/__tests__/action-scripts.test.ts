import { describe, expect, test } from "bun:test";
import { TYPE_PREPARE_BODY, domSelectBody } from "../../../../apps/desktop/ardia-plugin/src/shared/action-scripts";

describe("in-page select script", () => {
  class FakeEvent { constructor(readonly type: string, readonly init: { bubbles?: boolean }) {} }
  class FakeSelect {
    disabled = false;
    events: { type: string; bubbles?: boolean }[] = [];
    setterHits = 0;
    focused = false;
    _v = "";
    constructor(readonly options: { value: string; textContent: string; label: string; disabled: boolean; selected: boolean }[]) {}
    scrollIntoView() {}
    focus() { this.focused = true; }
    dispatchEvent(event: FakeEvent) { this.events.push({ type: event.type, bubbles: event.init.bubbles }); return true; }
  }
  Object.defineProperty(FakeSelect.prototype, "value", {
    configurable: true,
    get(this: FakeSelect) { return this._v; },
    set(this: FakeSelect, v: string) { this._v = v; this.setterHits++; for (const o of this.options) o.selected = o.value === v; },
  });
  const statusSelect = () => new FakeSelect([
    { value: "", textContent: "Choose…", label: "Choose…", disabled: true, selected: true },
    { value: "open", textContent: " Open ", label: "Open", disabled: false, selected: false },
    { value: "pickup_bag_scan", textContent: "Pickup Bag Scan", label: "Pickup Bag Scan", disabled: false, selected: false },
    { value: "canceled", textContent: "Canceled", label: "Canceled", disabled: false, selected: false },
    { value: "archived", textContent: "Archived", label: "Archived", disabled: true, selected: false },
  ]);
  const select = (el: unknown, value: string) =>
    new Function("el", "HTMLSelectElement", "Event", domSelectBody(value))(el, FakeSelect, FakeEvent) as { value: string; label: string };
  const current = (el: FakeSelect & { value?: string }) => (el as unknown as { value: string }).value;

  test("matches by exact value and fires bubbling input + change through the native setter", () => {
    const el = statusSelect();
    expect(select(el, "pickup_bag_scan")).toEqual({ value: "pickup_bag_scan", label: "Pickup Bag Scan" });
    expect(current(el)).toBe("pickup_bag_scan");
    expect(el.setterHits).toBe(1);
    expect(el.focused).toBe(true);
    expect(el.options.find((o) => o.value === "pickup_bag_scan")!.selected).toBe(true);
    expect(el.events).toEqual([{ type: "input", bubbles: true }, { type: "change", bubbles: true }]);
  });

  test("matches by exact trimmed label, then case-insensitively (preserving lowercase 's' and collapsing whitespace)", () => {
    const el = statusSelect();
    el.options.push({ value: "in_progress", textContent: "In   Progress", label: "In   Progress", disabled: false, selected: false });
    expect(select(el, "Pickup Bag Scan").value).toBe("pickup_bag_scan");
    expect(select(el, "In Progress")).toEqual({ value: "in_progress", label: "In Progress" });
    expect(select(el, "  Open ").value).toBe("open");
    expect(select(el, "CANCELED").value).toBe("canceled");
    expect(select(el, "pickup bag scan").value).toBe("pickup_bag_scan");
  });

  test("a missing or disabled option lists the enabled options so the agent can retry", () => {
    const el = statusSelect();
    expect(() => select(el, "Cancelled")).toThrow(/No enabled option matches "Cancelled"\. Available options: "Open" \(value "open"\), "Pickup Bag Scan" \(value "pickup_bag_scan"\), "Canceled" \(value "canceled"\)\./);
    expect(() => select(el, "Archived")).toThrow("No enabled option matches");
    expect(() => select(el, "Archived")).not.toThrow(/"Archived" \(value/);
    expect(el.events).toEqual([]);
    expect(el.setterHits).toBe(0);
  });

  test("caps the listed options at 25", () => {
    const many = new FakeSelect(Array.from({ length: 30 }, (_, i) => ({ value: `v${i}`, textContent: `Zone ${i}`, label: `Zone ${i}`, disabled: false, selected: false })));
    expect(() => select(many, "Nowhere")).toThrow(/"Zone 24" \(value "v24"\), … \(\+5 more\)\.$/);
  });

  test("rejects non-select and disabled select elements", () => {
    expect(() => select({}, "Open")).toThrow("Element is not a select dropdown.");
    const el = statusSelect();
    el.disabled = true;
    expect(() => select(el, "Open")).toThrow("Select element is disabled.");
  });

  test("type on a <select> points the agent at the select action", () => {
    const prepare = new Function("el", "HTMLSelectElement", "HTMLInputElement", "HTMLTextAreaElement", "document", TYPE_PREPARE_BODY);
    expect(() => prepare(statusSelect(), FakeSelect, class {}, class {}, {}))
      .toThrow('Element is a <select> dropdown. Use action kind "select" instead of "type".');
  });
});
