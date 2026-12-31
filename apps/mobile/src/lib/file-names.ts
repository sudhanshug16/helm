/** The system needs a type to give a saved file the right extension; anything else is saved under its own name. */
const TYPES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic",
  mp4: "video/mp4", mov: "video/quicktime", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav",
  pdf: "application/pdf", txt: "text/plain", csv: "text/csv", html: "text/html", zip: "application/zip",
};

const splitName = (name: string) => /^(.+?)(\.[^.]+)?$/.exec(name)!;

export const mimeTypeOf = (name: string): string => TYPES[splitName(name)[2]?.slice(1).toLowerCase() ?? ""] ?? "application/octet-stream";

/** Macs treat names as the same that differ only in case or in how an accent is stored. */
const sameName = (name: string) => name.normalize("NFC").toLowerCase();

/** `name`, or "name (2).ext" when the folder has it already. */
export function freeName(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map(sameName));
  const [, base, extension = ""] = splitName(name);
  for (let count = 1; ; count++) {
    const free = count === 1 ? name : `${base} (${count})${extension}`;
    if (!used.has(sameName(free))) return free;
  }
}
