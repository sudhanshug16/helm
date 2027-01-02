import { describe, expect, test } from "bun:test";
import { summarize, testArgs } from "../check";

describe("testArgs", () => {
  test("full suite, changed only, and changed since a ref", () => {
    expect(testArgs([])).toEqual(["test", "--isolate", "--timeout", "20000"]);
    expect(testArgs(["--changed"])).toEqual(["test", "--isolate", "--timeout", "20000", "--changed"]);
    expect(testArgs(["--since=origin/master"])).toEqual(["test", "--isolate", "--timeout", "20000", "--changed=origin/master"]);
  });

  test("rejects anything else, so a typo can't silently run the wrong tests", () => {
    expect(() => testArgs(["--chnaged"])).toThrow("Unknown option '--chnaged'");
    expect(() => testArgs(["--since="])).toThrow("Unknown option");
  });
});

describe("summarize", () => {
  test("keeps type errors, failures and totals, drops the rest", () => {
    const log = [
      "@helm/core typecheck: src/a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "@helm/core typecheck: Exited with code 2",
      "@helm/hub typecheck: Exited with code 0",
      "(pass) works [1.00ms]",
      "(fail) breaks [2.00ms]",
      " 1 pass",
      " 1 fail",
      "Ran 2 tests across 1 file. [10.00ms]",
    ].join("\n");
    expect(summarize(log)).toEqual([
      "@helm/core typecheck: src/a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "@helm/core typecheck: Exited with code 2",
      "(fail) breaks [2.00ms]",
      " 1 pass",
      " 1 fail",
      "Ran 2 tests across 1 file. [10.00ms]",
    ]);
  });

  test("caps a flood of errors and says how many were cut", () => {
    const lines = summarize(Array.from({ length: 50 }, (_, i) => `(fail) t${i}`).join("\n"));
    expect(lines).toHaveLength(41);
    expect(lines.at(-1)).toBe("… 10 more in the log");
  });
});
