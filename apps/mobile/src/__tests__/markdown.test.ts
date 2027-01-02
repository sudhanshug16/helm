import { expect, test } from "bun:test";
import "./helpers/native-mocks";

const { parseInline, parseMarkdownBlocks, safeImageUrl, safeLinkUrl } = await import("../components/chat");
const { prepareNativeMarkdown } = await import("../components/chat/MarkdownText");

test("parses headings, paragraphs, quotes, lists, tasks, tables, images and rules", () => {
  const blocks = parseMarkdownBlocks([
    "# Title", "## Sub ##", "#### Deep", "", "Line one", "line two", "",
    "> quoted", "> more", "", "- a", "* b", "  continued", "",
    "- [x] Verify batch", "- [ ] Post credit memo", "",
    "3. three", "4) four", "",
    "| Invoice | Delta | Status |",
    "| --- | ---: | :---: |",
    "| INV-1042 | **+$420** | FX drift |",
    "| INV-1044 | ~~$15~~ $0 | Waived |", "",
    "![Screenshot](https://helm.dev/shot.png)", "",
    "---",
  ].join("\n"));
  expect(blocks).toEqual([
    { type: "heading", level: 1, text: "Title" },
    { type: "heading", level: 2, text: "Sub" },
    { type: "heading", level: 3, text: "Deep" },
    { type: "paragraph", text: "Line one\nline two" },
    { type: "quote", text: "quoted\nmore" },
    { type: "list", ordered: false, start: 1, items: [{ text: "a" }, { text: "b continued" }] },
    { type: "list", ordered: false, start: 1, items: [{ text: "Verify batch", checked: true }, { text: "Post credit memo", checked: false }] },
    { type: "list", ordered: true, start: 3, items: [{ text: "three" }, { text: "four" }] },
    {
      type: "table",
      headers: ["Invoice", "Delta", "Status"],
      alignments: ["left", "right", "center"],
      rows: [
        ["INV-1042", "**+$420**", "FX drift"],
        ["INV-1044", "~~$15~~ $0", "Waived"],
      ],
    },
    { type: "image", alt: "Screenshot", src: "https://helm.dev/shot.png" },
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

test("parses inline bold, italic, strikethrough, code, images and links (including helm:// and slack://)", () => {
  expect(parseInline("a **bold** and *it* or _em_ and ~~old~~ with `x*y` end")).toEqual([
    { type: "text", text: "a " },
    { type: "bold", children: [{ type: "text", text: "bold" }] },
    { type: "text", text: " and " },
    { type: "italic", children: [{ type: "text", text: "it" }] },
    { type: "text", text: " or " },
    { type: "italic", children: [{ type: "text", text: "em" }] },
    { type: "text", text: " and " },
    { type: "strike", children: [{ type: "text", text: "old" }] },
    { type: "text", text: " with " },
    { type: "code", text: "x*y" },
    { type: "text", text: " end" },
  ]);
  expect(parseInline("see [docs](https://helm.dev/x) and [Main](helm://chat/thread/thr_01TEST) and [#ops](slack://channel?team=T1&id=C1)")).toEqual([
    { type: "text", text: "see " },
    { type: "link", url: "https://helm.dev/x", children: [{ type: "text", text: "docs" }] },
    { type: "text", text: " and " },
    { type: "link", url: "helm://chat/thread/thr_01TEST", children: [{ type: "text", text: "Main" }] },
    { type: "text", text: " and " },
    { type: "link", url: "slack://channel?team=T1&id=C1", children: [{ type: "text", text: "#ops" }] },
  ]);
  expect(parseInline("visit https://helm.dev.")).toEqual([
    { type: "text", text: "visit " },
    { type: "link", url: "https://helm.dev", children: [{ type: "text", text: "https://helm.dev" }] },
    { type: "text", text: "." },
  ]);
  const onePxPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  expect(parseInline(`inline ![icon](${onePxPng}) ok`)).toEqual([
    { type: "text", text: "inline " },
    { type: "image", alt: "icon", src: onePxPng },
    { type: "text", text: " ok" },
  ]);
});

test("leaves snake_case, lone asterisks and escapes alone", () => {
  expect(parseInline("my_var_name")).toEqual([{ type: "text", text: "my_var_name" }]);
  expect(parseInline("2 * 3 * 4")).toEqual([{ type: "text", text: "2 * 3 * 4" }]);
  expect(parseInline("\\*not italic\\*")).toEqual([{ type: "text", text: "*not italic*" }]);
});

test("only allows safe web, mailto, tel, slack:// and validated helm:// links", () => {
  expect(safeLinkUrl("https://a.dev")).toBe("https://a.dev");
  expect(safeLinkUrl("http://a.dev")).toBe("http://a.dev");
  expect(safeLinkUrl("mailto:me@a.dev")).toBe("mailto:me@a.dev");
  expect(safeLinkUrl("tel:+15551234")).toBe("tel:+15551234");
  expect(safeLinkUrl("helm://chat/thread/thr_01TEST")).toBe("helm://chat/thread/thr_01TEST");
  expect(safeLinkUrl("helm://chat/studio/app_demo")).toBe("helm://chat/studio/app_demo");
  expect(safeLinkUrl("slack://channel?team=T1&id=C1")).toBe("slack://channel?team=T1&id=C1");
  expect(safeLinkUrl("helm://chat/other/x")).toBeNull();
  expect(safeLinkUrl("helm://chat/thread/../../etc")).toBeNull();
  expect(safeLinkUrl("javascript:alert(1)")).toBeNull();
  expect(safeLinkUrl("file:///etc/passwd")).toBeNull();
  expect(safeLinkUrl("intent://scan")).toBeNull();
  expect(parseInline("[x](javascript:alert(1))")[0]).toMatchObject({ type: "link", url: null });
});

test("safeImageUrl permits bounded data:image/* and own pod attachments only (never arbitrary remote URLs)", () => {
  const onePxPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  expect(safeImageUrl(onePxPng)).toBe(onePxPng);
  expect(safeImageUrl("data:image/png;base64,iVBORw0=")).toBeNull();
  expect(safeImageUrl("/api/attachments/att_123")).toBe("/api/attachments/att_123");
  expect(safeImageUrl("https://example.com/a.png")).toBeNull();
  expect(safeImageUrl("http://192.168.1.1/admin.png")).toBeNull();
  expect(safeImageUrl("/api/attachments/../secret")).toBeNull();
  expect(safeImageUrl("data:text/html;base64,PHNjcmlwdD4=")).toBeNull();
  expect(safeImageUrl("javascript:alert(1)")).toBeNull();
});

test("prepareNativeMarkdown escapes raw HTML and strips unsafe images while keeping code intact", () => {
  const input = [
    "Hello <script>alert(1)</script> and <img src=\"https://evil.test/x.png\"> and <video src=\"x\">",
    "Inline `<div class=\"ok\">` stays verbatim.",
    "![bad](javascript:alert(1)) and ![traversal](/api/attachments/../secret) and ![ok](/api/attachments/att_1)",
    "```html",
    "<div class=\"code\"><img src=\"x\"></div>",
    "```",
  ].join("\n");
  const out = prepareNativeMarkdown(input);
  expect(out).toContain("&lt;script>alert(1)&lt;/script>");
  expect(out).toContain("&lt;img src=\"https://evil.test/x.png\">");
  expect(out).toContain("&lt;video src=\"x\">");
  expect(out).toContain("`<div class=\"ok\">`");
  expect(out).toContain("[bad] and [traversal] and ![ok](/api/attachments/att_1)");
  expect(out).toContain("<div class=\"code\"><img src=\"x\"></div>");
});
