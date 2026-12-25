import { expect, test } from "bun:test";
import { splitSystemNote } from "../lib/system-note";

test("a long system note keeps its headline and hides the report; a short one is unchanged", () => {
  expect(splitSystemNote('Background chat "Read the code" (thr_1) finished.\n\nLong report\n\nmore')).toEqual({
    headline: 'Background chat "Read the code" (thr_1) finished.', details: "Long report\n\nmore",
  });
  expect(splitSystemNote("Run cancelled")).toEqual({ headline: "Run cancelled" });
});
