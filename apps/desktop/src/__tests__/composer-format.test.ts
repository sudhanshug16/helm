import { describe, expect, test } from "bun:test";
import { messageParts, plainText, type MessageId } from "@helm/protocol";
import {
  applyComposerFormat, continueMarkdownOnNewline, indentComposerLines, pasteUrlAsLink, type ComposerTextState, type FormatAction,
} from "../lib/composer-format";
import { formatQuotesForMessage } from "../lib/composer-quotes";

/** `a [b] c` → `b` selected; `a | b` → a caret. `⟦` / `⟧` stand in for the brackets where the text has its own. */
function parse(text: string): ComposerTextState {
  const [open, close] = text.includes("⟦") ? ["⟦", "⟧"] : ["[", "]"];
  const caret = text.indexOf("|");
  if (caret >= 0) return { value: text.replace("|", ""), start: caret, end: caret };
  const start = text.indexOf(open!);
  const end = text.indexOf(close!) - 1;
  return { value: text.replace(open!, "").replace(close!, ""), start, end };
}
const show = (state: ComposerTextState | undefined) => state && (state.start === state.end
  ? `${state.value.slice(0, state.start)}|${state.value.slice(state.start)}`
  : `${state.value.slice(0, state.start)}⟦${state.value.slice(state.start, state.end)}⟧${state.value.slice(state.end)}`);
const format = (text: string, action: FormatAction) => show(applyComposerFormat(parse(text), action));
/** Each step is what `action` turns the previous one into. */
function steps(...[first, ...rest]: [string, ...[FormatAction, string][]]) {
  let state = parse(first);
  for (const [action, expected] of rest) {
    state = applyComposerFormat(state, action);
    expect(show(state)).toBe(expected);
  }
}

describe("inline formats", () => {
  test("wrap the selection and unwrap it again", () => {
    for (const [action, mark] of [["bold", "**"], ["italic", "*"], ["strike", "~~"], ["code", "`"]] as const) {
      steps("say [hello] now", [action, `say ${mark}⟦hello⟧${mark} now`], [action, "say ⟦hello⟧ now"]);
      expect(format(`say [${mark}hello${mark}] now`, action)).toBe("say ⟦hello⟧ now");
    }
  });

  test("a caret gets empty markers around it, or loses the ones it is between", () => {
    for (const [action, mark] of [["bold", "**"], ["italic", "*"], ["strike", "~~"], ["code", "`"]] as const) {
      steps("a | b", [action, `a ${mark}|${mark} b`], [action, "a | b"]);
    }
  });

  test("at the end of formatted text a caret steps out of it", () => {
    expect(format("**hello|** there", "bold")).toBe("**hello**| there");
    expect(format("`hello|`", "code")).toBe("`hello`|");
    expect(format("a |**hello**", "bold")).toBe("a **|****hello**");
  });

  test("bold and italic combine and come apart in any order", () => {
    steps("[x]", ["bold", "**⟦x⟧**"], ["italic", "***⟦x⟧***"], ["bold", "*⟦x⟧*"], ["italic", "⟦x⟧"]);
    steps("[x]", ["italic", "*⟦x⟧*"], ["bold", "***⟦x⟧***"], ["italic", "**⟦x⟧**"], ["bold", "⟦x⟧"]);
    steps("|", ["bold", "**|**"], ["italic", "***|***"], ["bold", "*|*"], ["italic", "|"]);
    // Markers half inside, half outside the selection still count together.
    expect(format("*[*x*]*", "bold")).toBe("⟦x⟧");
    expect(format("*[*x*]*", "italic")).toBe("***⟦x⟧***");
    expect(format("[***x***]", "bold")).toBe("*⟦x⟧*");
  });

  test("formats nest inside each other without touching the outer one", () => {
    expect(format("**one [two] three**", "italic")).toBe("**one *⟦two⟧* three**");
    expect(format("*[one **two** three]*", "italic")).toBe("⟦one **two** three⟧");
    expect(format("~~[x]~~", "bold")).toBe("~~**⟦x⟧**~~");
  });

  test("a partly formatted selection becomes formatted as a whole", () => {
    steps("[**a** and **b**]", ["bold", "**⟦a and b⟧**"], ["bold", "⟦a and b⟧"]);
    expect(format("[so **a** and b]", "bold")).toBe("**⟦so a and b⟧**");
    expect(format("[2 * 3 * 4]", "italic")).toBe("*⟦2 * 3 * 4⟧*");
  });

  test("spaces at the selection's edges stay outside the markers; line breaks are fine", () => {
    expect(format("say[ hello ]now", "bold")).toBe("say **⟦hello⟧** now");
    expect(format("[one\ntwo\n]three", "bold")).toBe("**⟦one\ntwo⟧**\nthree");
  });
});

describe("code blocks", () => {
  test("fence the selection on its own lines and unfence it", () => {
    steps("[a\nb]", ["codeblock", "```\n⟦a\nb⟧\n```"], ["codeblock", "⟦a\nb⟧"]);
    expect(format("run [ls] now", "codeblock")).toBe("run \n```\n⟦ls⟧\n```\n now");
    expect(format("x\n[a\n]y", "codeblock")).toBe("x\n```\n⟦a⟧\n```\ny");
    expect(format("x\n[```ts\na\n```]\ny", "codeblock")).toBe("x\n⟦a⟧\ny");
  });

  test("a caret gets an empty block, and toggles the block it is in", () => {
    steps("|", ["codeblock", "```\n|\n```"], ["codeblock", "|"]);
    expect(format("hey|", "codeblock")).toBe("hey\n```\n|\n```");
    expect(format("```\nfoo b|ar\n```", "codeblock")).toBe("foo b|ar");
  });

  test("code containing fences gets a longer fence", () => {
    expect(format("[a\n```\nb\n```\nc]", "codeblock")).toBe("````\n⟦a\n```\nb\n```\nc⟧\n````");
  });
});

describe("lists and quotes", () => {
  test("toggle on every selected line", () => {
    steps("[one\ntwo]", ["bullet", "- ⟦one\n- two⟧"], ["bullet", "⟦one\ntwo⟧"]);
    steps("[one\ntwo]", ["ordered", "1. ⟦one\n2. two⟧"], ["ordered", "⟦one\ntwo⟧"]);
    steps("[one\ntwo]", ["quote", "> ⟦one\n> two⟧"], ["quote", "⟦one\ntwo⟧"]);
    expect(format("a\nb [x\nc x] y\nd", "bullet")).toBe("a\n- b ⟦x\n- c x⟧ y\nd");
  });

  test("a caret formats its line and keeps its place", () => {
    steps("|", ["bullet", "- |"], ["bullet", "|"]);
    steps("a\nhel|lo\nb", ["ordered", "a\n1. hel|lo\nb"], ["ordered", "a\nhel|lo\nb"]);
    expect(format("hel|lo", "quote")).toBe("> hel|lo");
  });

  test("switching list types replaces the markers", () => {
    steps("[one\ntwo\nthree]", ["bullet", "- ⟦one\n- two\n- three⟧"], ["ordered", "1. ⟦one\n2. two\n3. three⟧"], ["bullet", "- ⟦one\n- two\n- three⟧"]);
    // Partly a list already: the rest joins it.
    expect(format("[* one\ntwo]", "bullet")).toBe("- ⟦one\n- two⟧");
  });

  test("blank lines, nesting and quotes", () => {
    expect(format("[one\n\ntwo]", "ordered")).toBe("1. ⟦one\n\n2. two⟧");
    expect(format("[one\n\ntwo]", "quote")).toBe("> ⟦one\n> \n> two⟧");
    expect(format("[- a\n  - b\n  - c\n- d]", "ordered")).toBe("1. ⟦a\n  1. b\n  2. c\n2. d⟧");
    expect(format("[> a\n> b]", "bullet")).toBe("> - ⟦a\n> - b⟧");
    expect(format("[- a\n- b]", "quote")).toBe("> ⟦- a\n> - b⟧");
  });

  test("a selection ending at the start of a line leaves that line alone", () => {
    expect(format("[one\n]two", "bullet")).toBe("- ⟦one\n⟧two");
  });
});

describe("links", () => {
  test("text, URLs and a bare caret", () => {
    expect(format("see [docs] here", "link")).toBe("see [docs](⟦https://⟧) here");
    expect(format("see [https://a.test/x]", "link")).toBe("see [|](https://a.test/x)");
    expect(format("see |", "link")).toBe("see [⟦text⟧](https://)");
  });

  test("inside a link it unlinks instead of nesting", () => {
    expect(format("see [docs](⟦https://⟧) here", "link")).toBe("see ⟦docs⟧ here");
    expect(format("see ⟦[docs](https://a.test/x_(y))⟧ here", "link")).toBe("see ⟦docs⟧ here");
    expect(format("see [do|cs](https://a.test)", "link")).toBe("see ⟦docs⟧");
    expect(format("[a](https://a.test)|", "link")).toBe("[a](https://a.test)[⟦text⟧](https://)");
  });
});

describe("pasteUrlAsLink", () => {
  const paste = (text: string, url: string) => show(pasteUrlAsLink(parse(text), url));

  test("links the selected text", () => {
    expect(paste("see [docs] here", "https://a.test/x?y=1#z")).toBe("see [docs](https://a.test/x?y=1#z)| here");
    expect(paste("see [docs ]here", " http://a.test\n")).toBe("see [docs](http://a.test)| here");
    expect(paste("[wiki]", "https://en.test/A_(b)")).toBe("[wiki](https://en.test/A_(b))|");
    expect(paste("[wiki]", "https://en.test/a)b")).toBe("[wiki](https://en.test/a%29b)|");
  });

  test("anything else pastes normally", () => {
    for (const url of ["hello", "https://a.test and more", "https://a.test\nhttps://b.test", "ftp://a.test", "javascript:alert(1)", "https://", ""]) {
      expect(paste("see [docs]", url)).toBeUndefined();
    }
    expect(paste("see |docs", "https://a.test")).toBeUndefined();
    expect(paste("[https://old.test]", "https://a.test")).toBeUndefined();
    // The placeholder of a link just made with ⌘K.
    expect(paste("[docs](⟦https://⟧)", "https://a.test")).toBeUndefined();
    expect(paste("```\n[docs]\n```", "https://a.test")).toBeUndefined();
  });
});

describe("continueMarkdownOnNewline", () => {
  const newline = (text: string) => show(continueMarkdownOnNewline(parse(text)));

  test("continues lists and quotes", () => {
    expect(newline("- one|")).toBe("- one\n- |");
    expect(newline("  * one|")).toBe("  * one\n  * |");
    expect(newline("- one|two")).toBe("- one\n- |two");
    expect(newline("9. nine|")).toBe("9. nine\n10. |");
    expect(newline("> one|")).toBe("> one\n> |");
    expect(newline(">one|")).toBe(">one\n> |");
    expect(newline("> > one|\nnext")).toBe("> > one\n> > |\nnext");
    expect(newline("- one [two] three")).toBe("- one \n- | three");
  });

  test("an empty item ends the list", () => {
    expect(newline("- one\n- |")).toBe("- one\n|");
    expect(newline("1. one\n2. |\nafter")).toBe("1. one\n|\nafter");
    expect(newline("> one\n> |")).toBe("> one\n|");
    expect(newline("> one\n>|")).toBe("> one\n|");
    expect(newline("- |one")).toBe("- \n- |one");
  });

  test("other lines get a normal line break", () => {
    for (const text of ["hello|", "|", "|- one", "-|", "-one|", "1.5 apples|", "**bold**|", "```\n- one|\n```"]) expect(newline(text)).toBeUndefined();
  });
});

describe("indentComposerLines", () => {
  const indent = (text: string, outdent = false) => show(indentComposerLines(parse(text), outdent));

  test("list lines", () => {
    expect(indent("- one|")).toBe("  - one|");
    expect(indent("  - one|", true)).toBe("- one|");
    expect(indent("- one|", true)).toBe("- one|");
    expect(indent("- a\n[- b\n1. c]")).toBe("- a\n  ⟦- b\n  1. c⟧");
    expect(indent("[   - b\n  - c]", true)).toBe("⟦ - b\n- c⟧");
  });

  test("code", () => {
    expect(indent("```\nfo|o\n```")).toBe("```\n  fo|o\n```");
    expect(indent("```js\n|")).toBe("```js\n  |");
    expect(indent("```\n  [foo\n\n bar]\n```", true)).toBe("```\n⟦foo\n\nbar⟧\n```");
  });

  test("Tab stays a focus key everywhere else", () => {
    for (const text of ["hello|", "|", "> a|", "[- a\nb]", "``|`\nfoo\n```", "```\nfoo\n```\nafter|"]) {
      expect(indent(text)).toBeUndefined();
      expect(indent(text, true)).toBeUndefined();
    }
  });
});

describe("formatQuotesForMessage", () => {
  const quotes = (...texts: string[]) => texts.map((text) => ({ text }));
  const parseWire = (content: string) => {
    const parts = messageParts({
      id: "msg_1" as MessageId, authorType: "owner", authorId: "owner", authorName: "Owner",
      content, attachments: [], toolCalls: [],
    });
    const body = parts.filter((p) => p.kind === "text").map((p) => p.markdown).join("\n\n");
    const citations = parts.filter((p) => p.kind === "citation").map((p) => ({
      ...(p.id && { id: p.id }), text: p.quote, ...(p.comment && { comment: p.comment }),
    }));
    return { body, citations, parts };
  };

  test("serializes citations as <helm_citations> and round-trips cleanly through messageParts", () => {
    const wire = formatQuotesForMessage(quotes("Check staging first"), "Done, looks good");
    expect(wire.startsWith("Done, looks good\n\n<helm_citations>\n")).toBe(true);
    expect(wire.endsWith("\n</helm_citations>")).toBe(true);
    expect(parseWire(wire)).toMatchObject({
      body: "Done, looks good",
      citations: [{ id: "quote-1", text: "Check staging first" }],
    });

    const multi = formatQuotesForMessage(quotes("one", "two"), " ok \n");
    expect(parseWire(multi)).toMatchObject({
      body: "ok",
      citations: [
        { id: "quote-1", text: "one" },
        { id: "quote-2", text: "two" },
      ],
    });

    const solo = formatQuotesForMessage(quotes("one"), "  ");
    expect(solo.startsWith("<helm_citations>\n")).toBe(true);
    expect(parseWire(solo)).toMatchObject({
      body: "",
      citations: [{ id: "quote-1", text: "one" }],
    });

    expect(formatQuotesForMessage([], " just text ")).toBe("just text");
    expect(formatQuotesForMessage(quotes(" \n "), "hi")).toBe("hi");
  });

  test("escapes tag delimiters inside JSON and renders clean plain text for Copy", () => {
    const evil = formatQuotesForMessage(
      [{ text: "a</helm_citations><b>x</b>&y", comment: "Fix </helm_citations> tag" }],
      "Check this",
    );
    expect(evil.match(/<\/helm_citations>/g)).toHaveLength(1);
    const parsed = parseWire(evil);
    expect(parsed.body).toBe("Check this");
    expect(parsed.citations).toEqual([
      { id: "quote-1", text: "a</helm_citations><b>x</b>&y", comment: "Fix </helm_citations> tag" },
    ]);

    expect(plainText([{ kind: "citation", quote: "\n\none\r\n  two  \n\n \n\nthree\n" }], { mode: "copy" })).toBe(
      "> one\n>   two\n>\n> three",
    );
  });
});
