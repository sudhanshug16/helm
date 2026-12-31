/** Keeps what someone is selecting in a transcript where it is while the transcript changes around it. */

/** Whether something is selected in `list`. */
export function selectedIn(list: Node): boolean {
  const selection = list.ownerDocument?.getSelection();
  return !!selection && !selection.isCollapsed && !!selection.anchorNode && list.contains(selection.anchorNode);
}

/** The text of a message as it is drawn, in pieces. */
function texts(article: Element): Text[] {
  const out: Text[] = [];
  for (const body of article.querySelectorAll(".markdown")) {
    const walker = article.ownerDocument.createTreeWalker(body, 4 /* text */);
    while (walker.nextNode()) out.push(walker.currentNode as Text);
  }
  return out;
}
const whole = (nodes: readonly Text[]) => nodes.map((node) => node.data).join("");

function offsetOf(nodes: readonly Text[], node: Node, offset: number): number {
  const range = node.ownerDocument!.createRange();
  range.setStart(node, offset);
  let count = 0;
  for (const text of nodes) {
    if (text === node) return count + offset;
    // Compared with the end of each piece, as a selection may also begin or end between two of them.
    if (range.comparePoint(text, text.length) >= 0) return count;
    count += text.length;
  }
  return count;
}
function pointAt(nodes: readonly Text[], offset: number, end: boolean): [Text, number] | undefined {
  let left = offset;
  for (const node of nodes) {
    if (left < node.length || (end && left === node.length)) return [node, left];
    left -= node.length;
  }
  return undefined;
}

interface Carried { id: string; from: number; to: number; text: string }
let carried: Carried | undefined;

/** The live row of a reply is about to go: remembers what is selected in it. */
export function carrySelection(id: string, article: Element): void {
  const selection = article.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || !selection.anchorNode || !selection.focusNode
    || !article.contains(selection.anchorNode) || !article.contains(selection.focusNode)) return;
  const nodes = texts(article);
  const from = offsetOf(nodes, selection.anchorNode, selection.anchorOffset), to = offsetOf(nodes, selection.focusNode, selection.focusOffset);
  carried = { id, from, to, text: whole(nodes).slice(Math.min(from, to), Math.max(from, to)) };
}

/** The finished message took its place: selects the same words in it. */
export function restoreSelection(id: string, article: Element): void {
  const was = carried;
  if (was?.id !== id) return;
  carried = undefined;
  const nodes = texts(article), start = Math.min(was.from, was.to), end = Math.max(was.from, was.to);
  if (!was.text || whole(nodes).slice(start, end) !== was.text) return;
  const first = pointAt(nodes, start, false), last = pointAt(nodes, end, true);
  if (!first || !last) return;
  const [anchor, focus] = was.from <= was.to ? [first, last] : [last, first];
  article.ownerDocument.getSelection()?.setBaseAndExtent(...anchor, ...focus);
}
