import { Fragment, memo, useMemo, useState, type ReactNode } from "react";
import { Linking, Pressable, ScrollView, Text, View, type StyleProp, type TextStyle } from "react-native";
import { copyText } from "../lib/clipboard";
import { useThemeColors } from "../lib/theme";

/* ------------------------------------------------------------------------ */
/* Pure parser                                                              */
/* ------------------------------------------------------------------------ */

export type InlineNode =
  | { type: "text"; text: string }
  | { type: "bold"; children: InlineNode[] }
  | { type: "italic"; children: InlineNode[] }
  | { type: "code"; text: string }
  /** `url` is `null` when the target uses a disallowed scheme (rendered as plain text). */
  | { type: "link"; url: string | null; children: InlineNode[] };

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "paragraph"; text: string }
  | { type: "code"; lang?: string; code: string; /** Fence not closed yet (streaming). */ open?: boolean }
  | { type: "quote"; text: string }
  | { type: "list"; ordered: boolean; start: number; items: string[] }
  | { type: "rule" };

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const ORDERED = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;
const CONTINUATION = /^\s{2,}\S/;

const startsBlock = (line: string) =>
  FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || BULLET.test(line) || ORDERED.test(line);

/** Splits markdown into blocks: headings, fenced code, quotes, lists, rules and paragraphs. */
export function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) { index++; continue; }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const body: string[] = [];
      index++;
      let closed = false;
      while (index < lines.length) {
        const candidate = lines[index]!;
        if (candidate.trim().startsWith(marker[0]!.repeat(marker.length)) && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(candidate)) {
          closed = true;
          index++;
          break;
        }
        body.push(candidate);
        index++;
      }
      blocks.push({ type: "code", ...(fence[2] && { lang: fence[2] }), code: body.join("\n"), ...(!closed && { open: true }) });
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ type: "rule" });
      index++;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: Math.min(3, heading[1]!.length) as 1 | 2 | 3, text: heading[2]! });
      index++;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (index < lines.length && QUOTE.test(lines[index]!)) {
        body.push(QUOTE.exec(lines[index]!)![1]!);
        index++;
      }
      blocks.push({ type: "quote", text: body.join("\n") });
      continue;
    }

    const bullet = BULLET.exec(line);
    const ordered = ORDERED.exec(line);
    if (bullet || ordered) {
      const isOrdered = !bullet;
      const pattern = isOrdered ? ORDERED : BULLET;
      const items: string[] = [];
      const start = isOrdered ? Number(ordered![1]) : 1;
      while (index < lines.length) {
        const current = lines[index]!;
        const match = pattern.exec(current);
        if (match) {
          items.push(isOrdered ? match[2]! : match[1]!);
        } else if (items.length && CONTINUATION.test(current) && !FENCE.test(current)) {
          items[items.length - 1] += ` ${current.trim()}`;
        } else {
          break;
        }
        index++;
      }
      blocks.push({ type: "list", ordered: isOrdered, start, items });
      continue;
    }

    const body: string[] = [];
    while (index < lines.length && lines[index]!.trim() && (body.length === 0 || !startsBlock(lines[index]!))) {
      body.push(lines[index]!);
      index++;
    }
    blocks.push({ type: "paragraph", text: body.join("\n") });
  }
  return blocks;
}

const SAFE_LINK = /^(https?:\/\/[^\s]+|mailto:[^\s]+|tel:[+\d][\d\s().-]*)$/i;

/** Returns the URL when it uses an allowed scheme (`https:`, `http:`, `mailto:`, `tel:`), else `null`. */
export function safeLinkUrl(url: string): string | null {
  const trimmed = url.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return SAFE_LINK.test(trimmed) ? trimmed : null;
}

const ESCAPABLE = /[\\`*_[\]()#>!+.-]/;
const isSpace = (char: string | undefined) => char === undefined || /\s/.test(char);
const isWord = (char: string | undefined) => char !== undefined && /[A-Za-z0-9]/.test(char);

function findItalicEnd(text: string, from: number, marker: string): number {
  for (let index = from; index < text.length; index++) {
    const char = text[index];
    if (char === "`") {
      const close = text.indexOf("`", index + 1);
      if (close !== -1) { index = close; continue; }
    }
    if (char !== marker) continue;
    if (text[index + 1] === marker) { index++; continue; }
    if (isSpace(text[index - 1])) continue;
    if (marker === "_" && isWord(text[index + 1])) continue;
    return index;
  }
  return -1;
}

/** Parses inline `**bold**`, `*italic*`, `` `code` ``, `[text](url)` and bare http(s) links. */
export function parseInline(text: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer) nodes.push({ type: "text", text: buffer });
    buffer = "";
  };
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    const next = text[index + 1];
    if (char === "\\" && next !== undefined && ESCAPABLE.test(next)) {
      buffer += next;
      index += 2;
      continue;
    }
    if (char === "`") {
      const close = text.indexOf("`", index + 1);
      if (close > index + 1) {
        flush();
        nodes.push({ type: "code", text: text.slice(index + 1, close) });
        index = close + 1;
        continue;
      }
    }
    if ((char === "*" || char === "_") && next === char) {
      const marker = char + char;
      const close = text.indexOf(marker, index + 2);
      if (close > index + 2 && !isSpace(text[index + 2]) && (char === "*" || !isWord(text[index - 1]))) {
        flush();
        nodes.push({ type: "bold", children: parseInline(text.slice(index + 2, close)) });
        index = close + 2;
        continue;
      }
    }
    if ((char === "*" || char === "_") && next !== char && !isSpace(next) && (char === "*" || !isWord(text[index - 1]))) {
      const close = findItalicEnd(text, index + 1, char);
      if (close > index + 1) {
        flush();
        nodes.push({ type: "italic", children: parseInline(text.slice(index + 1, close)) });
        index = close + 1;
        continue;
      }
    }
    if (char === "[") {
      const match = /^\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/.exec(text.slice(index));
      if (match) {
        flush();
        nodes.push({ type: "link", url: safeLinkUrl(match[2]!), children: parseInline(match[1]!) });
        index += match[0].length;
        continue;
      }
    }
    if ((char === "h" || char === "H") && !isWord(text[index - 1])) {
      const match = /^https?:\/\/[^\s<>()[\]]+/i.exec(text.slice(index));
      if (match) {
        const url = match[0].replace(/[.,;:!?'"]+$/, "");
        flush();
        nodes.push({ type: "link", url: safeLinkUrl(url), children: [{ type: "text", text: url }] });
        index += url.length;
        continue;
      }
    }
    buffer += char;
    index++;
  }
  flush();
  return nodes;
}

/** Plain text of inline nodes (for copy / accessibility). */
export function inlineText(nodes: InlineNode[]): string {
  return nodes.map((node) => node.type === "text" || node.type === "code" ? node.text : inlineText(node.children)).join("");
}

/* ------------------------------------------------------------------------ */
/* Renderer                                                                 */
/* ------------------------------------------------------------------------ */

const monoFamily = "monospace";

function Inline({ nodes, linkColor, codeBg, codeColor }: { nodes: InlineNode[]; linkColor: string; codeBg: string; codeColor: string }) {
  return (
    <>
      {nodes.map((node, position) => {
        switch (node.type) {
          case "text": return <Fragment key={position}>{node.text}</Fragment>;
          case "bold": return <Text key={position} style={{ fontWeight: "800" }}><Inline nodes={node.children} linkColor={linkColor} codeBg={codeBg} codeColor={codeColor} /></Text>;
          case "italic": return <Text key={position} style={{ fontStyle: "italic" }}><Inline nodes={node.children} linkColor={linkColor} codeBg={codeBg} codeColor={codeColor} /></Text>;
          case "code": return <Text key={position} style={{ fontFamily: monoFamily, backgroundColor: codeBg, color: codeColor, fontSize: 13 }}>{` ${node.text} `}</Text>;
          case "link": {
            const children = <Inline nodes={node.children} linkColor={linkColor} codeBg={codeBg} codeColor={codeColor} />;
            const url = node.url;
            return url
              ? <Text key={position} accessibilityRole="link" style={{ color: linkColor, textDecorationLine: "underline" }} onPress={() => void Linking.openURL(url).catch(() => undefined)}>{children}</Text>
              : <Text key={position}>{children}</Text>;
          }
        }
      })}
    </>
  );
}

function CodeBlock({ code, lang, open }: { code: string; lang?: string; open?: boolean }) {
  const c = useThemeColors();
  const [copied, setCopied] = useState(false);
  return (
    <View style={{ backgroundColor: c.bg, borderColor: c.line, borderWidth: 1, borderRadius: 12, overflow: "hidden" }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 10, paddingVertical: 6, backgroundColor: c.panelAlt }}>
        <Text style={{ color: c.muted, fontSize: 11, fontWeight: "700" }}>{lang || "code"}{open ? " …" : ""}</Text>
        <Pressable
          accessibilityRole="button" accessibilityLabel="Copy code" hitSlop={8}
          onPress={() => void copyText(code).then((ok) => {
            if (!ok) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })}
        >
          <Text style={{ color: copied ? c.green : c.accent, fontSize: 12, fontWeight: "700" }}>{copied ? "Copied" : "Copy"}</Text>
        </Pressable>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ padding: 10 }}>
        <Text selectable style={{ fontFamily: monoFamily, fontSize: 12.5, lineHeight: 18, color: c.text }}>{code}</Text>
      </ScrollView>
    </View>
  );
}

export const MarkdownText = memo(function MarkdownText({ text, color, style, selectable = true }: {
  text: string; color?: string; style?: StyleProp<TextStyle>; selectable?: boolean;
}) {
  const c = useThemeColors();
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);
  const ink = color ?? c.text;
  const base: StyleProp<TextStyle> = [{ color: ink, fontSize: 15, lineHeight: 22 }, style];
  const inline = (value: string): ReactNode => (
    <Inline nodes={parseInline(value)} linkColor={c.accent} codeBg={c.panelAlt} codeColor={c.text} />
  );
  return (
    <View style={{ gap: 8 }}>
      {blocks.map((block, position) => {
        switch (block.type) {
          case "heading":
            return (
              <Text key={position} accessibilityRole="header" selectable={selectable}
                style={[base, { fontWeight: "800", fontSize: block.level === 1 ? 21 : block.level === 2 ? 18 : 16, lineHeight: block.level === 1 ? 27 : 24 }]}>
                {inline(block.text)}
              </Text>
            );
          case "code":
            return <CodeBlock key={position} code={block.code} lang={block.lang} open={block.open} />;
          case "quote":
            return (
              <View key={position} style={{ borderLeftWidth: 3, borderLeftColor: c.line, paddingLeft: 10 }}>
                <Text selectable={selectable} style={[base, { color: c.muted }]}>{inline(block.text)}</Text>
              </View>
            );
          case "list":
            return (
              <View key={position} style={{ gap: 4 }}>
                {block.items.map((item, itemIndex) => (
                  <View key={itemIndex} style={{ flexDirection: "row", gap: 8, paddingLeft: 2 }}>
                    <Text style={[base, { color: c.muted, minWidth: block.ordered ? 20 : 10 }]}>{block.ordered ? `${block.start + itemIndex}.` : "•"}</Text>
                    <Text selectable={selectable} style={[base, { flex: 1 }]}>{inline(item)}</Text>
                  </View>
                ))}
              </View>
            );
          case "rule":
            return <View key={position} style={{ height: 1, backgroundColor: c.line, marginVertical: 4 }} />;
          case "paragraph":
            return <Text key={position} selectable={selectable} style={base}>{inline(block.text)}</Text>;
        }
      })}
    </View>
  );
});
