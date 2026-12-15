import { expect, test } from "bun:test";
import "./helpers/native-mocks";

const { parseInline, parseMarkdownBlocks, safeLinkUrl } = await import("../components/MarkdownText");

test("parses headings, paragraphs, quotes, lists and rules", () => {
  const blocks = parseMarkdownBlocks([
    "# Title", "## Sub ##", "#### Deep", "", "Line one", "line two", "",
    "> quoted", "> more", "", "- a", "* b", "  continued", "", "3. three", "4) four", "", "---",
  ].join("\n"));
  expect(blocks).toEqual([
    { type: "heading", level: 1, text: "Title" },
    { type: "heading", level: 2, text: "Sub" },
    { type: "heading", level: 3, text: "Deep" },
    { type: "paragraph", text: "Line one\nline two" },
    { type: "quote", text: "quoted\nmore" },
    { type: "list", ordered: false, start: 1, items: ["a", "b continued"] },
    { type: "list", ordered: true, start: 3, items: ["three", "four"] },
    { type: "rule" },
  ]);
});

test("parses fenced code blocks, keeping contents verbatim, including unclosed streaming fences", () => {
  expect(parseMarkdownBlocks("Run:\n```ts\nconst a = **1**;\n# not a heading\n```\nAfter")).toEqual([
    { type: "paragraph", text: "Run:" },
    { type: "code", lang: "ts", code: "const a = **1**;\n# not a heading" },
    { type: "paragraph", text: "After" },
  ]);
  expect(parseMarkdownBlocks("~~~\nraw\n")).toEqual([{ type: "code", code: "raw\n", open: true }]);
});

test("parses inline bold, italic, code and links", () => {
  expect(parseInline("a **bold** and *it* or _em_ with `x*y` end")).toEqual([
    { type: "text", text: "a " },
    { type: "bold", children: [{ type: "text", text: "bold" }] },
    { type: "text", text: " and " },
    { type: "italic", children: [{ type: "text", text: "it" }] },
    { type: "text", text: " or " },
    { type: "italic", children: [{ type: "text", text: "em" }] },
    { type: "text", text: " with " },
    { type: "code", text: "x*y" },
    { type: "text", text: " end" },
  ]);
  expect(parseInline("see [docs](https://helm.dev/x) now")).toEqual([
    { type: "text", text: "see " },
    { type: "link", url: "https://helm.dev/x", children: [{ type: "text", text: "docs" }] },
    { type: "text", text: " now" },
  ]);
  expect(parseInline("visit https://helm.dev.")).toEqual([
    { type: "text", text: "visit " },
    { type: "link", url: "https://helm.dev", children: [{ type: "text", text: "https://helm.dev" }] },
    { type: "text", text: "." },
  ]);
});

test("leaves snake_case, lone asterisks and escapes alone", () => {
  expect(parseInline("my_var_name")).toEqual([{ type: "text", text: "my_var_name" }]);
  expect(parseInline("2 * 3 * 4")).toEqual([{ type: "text", text: "2 * 3 * 4" }]);
  expect(parseInline("\\*not italic\\*")).toEqual([{ type: "text", text: "*not italic*" }]);
});

test("only allows https, http, mailto and tel links", () => {
  expect(safeLinkUrl("https://a.dev")).toBe("https://a.dev");
  expect(safeLinkUrl("http://a.dev")).toBe("http://a.dev");
  expect(safeLinkUrl("mailto:me@a.dev")).toBe("mailto:me@a.dev");
  expect(safeLinkUrl("tel:+15551234")).toBe("tel:+15551234");
  expect(safeLinkUrl("javascript:alert(1)")).toBeNull();
  expect(safeLinkUrl("file:///etc/passwd")).toBeNull();
  expect(safeLinkUrl("intent://scan")).toBeNull();
  expect(parseInline("[x](javascript:alert(1))")[0]).toMatchObject({ type: "link", url: null });
});
