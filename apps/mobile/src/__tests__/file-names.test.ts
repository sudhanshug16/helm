import { expect, test } from "bun:test";
import { freeName, mimeTypeOf } from "../lib/file-names";

test("an upload never takes the name of a file that is already there", () => {
  const taken = new Set(["IMG.jpg", "IMG (2).jpg", ".env", "notes"]);
  expect(freeName("IMG.jpg", taken)).toBe("IMG (3).jpg");
  expect(freeName("notes", taken)).toBe("notes (2)");
  expect(freeName(".env", taken)).toBe(".env (2)");
  expect(freeName("new.tar.gz", taken)).toBe("new.tar.gz");
});

test("saved files get a type the system knows", () => {
  expect(mimeTypeOf("Photo.JPG")).toBe("image/jpeg");
  expect(mimeTypeOf("archive.tar.xyz")).toBe("application/octet-stream");
  expect(mimeTypeOf("README")).toBe("application/octet-stream");
});
