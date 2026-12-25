import { describe, expect, test } from "bun:test";
import { remapRefs } from "../../electron/ref-remap";

const row = (name: string, ref: number) => `  - listitem [ref=e${ref}]:\n    - text: ${name}\n    - button "Delete" [ref=e${ref + 1}]`;
const list = (...rows: string[]) => [`- list [ref=e1]:`, ...rows].join("\n");

describe("remapRefs", () => {
  test("an unchanged page keeps every ref, whatever the new numbers and focus are", () => {
    const map = remapRefs(list(row("Ada", 2), row("Bob", 4)), list(row("Ada", 12), row("Bob", 14)).replace("[ref=e13]", "[active] [ref=e13]"));
    expect(Object.fromEntries(map)).toEqual({ e1: "e1", e2: "e12", e3: "e13", e4: "e14", e5: "e15" });
  });

  test("a changed page keeps only elements that are unique in both", () => {
    const before = `- textbox "Name" [ref=e2]\n- textbox "City" [ref=e3]\n${list(row("Ada", 4), row("Bob", 6))}`;
    const after = `- textbox "Name" [ref=e2]: Ada\n- textbox "City" [ref=e3]\n${list(row("Bob", 4), row("Ada", 6))}`;
    const map = remapRefs(before, after);
    expect(map.get("e3")).toBe("e3");
    for (const ref of ["e2", "e5", "e7"]) expect(map.has(ref)).toBe(false);
  });

  test("same name under a different parent is a different element", () => {
    expect(remapRefs(`- dialog "Delete order":\n  - button "OK" [ref=e2]`, `- dialog "Save draft":\n  - button "OK" [ref=e2]`).size).toBe(0);
  });
});
