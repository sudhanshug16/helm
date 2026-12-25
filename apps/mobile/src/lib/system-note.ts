/** A system message's first paragraph, and the rest when there is more (a T3 Code result, a background chat's report). */
export function splitSystemNote(content: string): { headline: string; details?: string } {
  const text = content.trim();
  const cut = text.indexOf("\n\n");
  if (cut < 0) return { headline: text };
  return { headline: text.slice(0, cut).trim(), details: text.slice(cut).trim() };
}
