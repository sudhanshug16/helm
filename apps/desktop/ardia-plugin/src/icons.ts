import { topics } from "./icon-data";

// The same choice Helm makes (apps/desktop/src/lib/chat-icons.ts), from the chat's id and title alone.
const TINTS = ["#5b86d8", "#2f9c84", "#cf7448", "#8f78d2", "#ac8424", "#c96a90", "#3a94b3", "#74973f"];
const keywords = new Map<string, number>();
topics.forEach(([words], index) => {
  for (const word of words.split(" ")) if (!keywords.has(word)) keywords.set(word, index);
});

function hash(text: string): number {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  return value >>> 0;
}

export function chatIcon(id: string, title: string): string {
  const seed = hash(id);
  const words = title.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const known = words.map((word) => keywords.get(word)).find((index) => index !== undefined);
  const glyph = topics[known ?? Math.floor(seed / TINTS.length) % topics.length]![1];
  const tint = TINTS[seed % TINTS.length]!;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24" fill="none" color="${tint}">${glyph.replaceAll("@", tint)}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
