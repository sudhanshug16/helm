const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** `<img>` in a plugin view takes inline images as base64 only. `svg` must be plain ASCII. */
export function svgImage(svg: string): string {
  let out = "";
  for (let i = 0; i < svg.length; i += 3) {
    const [a, b, c] = [svg.charCodeAt(i), svg.charCodeAt(i + 1), svg.charCodeAt(i + 2)];
    out += ALPHABET[a >> 2]! + ALPHABET[((a & 3) << 4) | (b >> 4)]!
      + (Number.isNaN(b) ? "=" : ALPHABET[((b & 15) << 2) | (c >> 6)]!) + (Number.isNaN(c) ? "=" : ALPHABET[c & 63]!);
  }
  return `data:image/svg+xml;base64,${out}`;
}
