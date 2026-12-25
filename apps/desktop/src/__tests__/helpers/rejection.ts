import { expect } from "bun:test";

/**
 * `await expect(promise).rejects.toThrow(expected)` for promises that wait on a real browser.
 * Bun's `.rejects` settles those several times slower than a plain `await`, so await first, then assert.
 * Fails when the promise resolves.
 */
export async function expectRejection(promise: Promise<unknown>, expected?: string | RegExp): Promise<void> {
  let outcome: { error: unknown } | undefined;
  try {
    await promise;
  } catch (error) {
    outcome = { error };
  }
  if (!outcome) throw new Error("Expected the promise to reject, but it resolved");
  const { error } = outcome;
  const rethrow = () => { throw error; };
  if (expected === undefined) expect(rethrow).toThrow();
  else expect(rethrow).toThrow(expected);
}
