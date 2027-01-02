import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MAX_DATA_IMAGE_BYTES,
  MAX_DATA_IMAGE_PX,
  safeLinkUrl,
  clickableWebUrl,
  studioImageSource,
  type AppNewsBannerDto,
} from "@helm/protocol";
import { Markdown, safeImageSource } from "../components/ui";
import { createViewLinkGate } from "../components/AppSandboxFrame";
import { formatToastNotice } from "../store/useHelmStore";
import { NewsAndConflicts } from "../views/apps/NewsAndConflicts";

/** Minimal valid PNG header with arbitrary width/height in its IHDR chunk. */
function fakePngDataUri(width: number, height: number): string {
  const buf = new Uint8Array(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.set([0x00, 0x00, 0x00, 0x0d], 8);
  buf.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  const view = new DataView(buf.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return `data:image/png;base64,${Buffer.from(buf).toString("base64")}`;
}

describe("Desktop Markdown, link, image, and external-text safety (shared @helm/protocol rules)", () => {
  test("blocks oversized data:image/* payloads (> 2 MB or > 4,096 px) in safeImageSource and Markdown", () => {
    const okPng = fakePngDataUri(128, 128);
    expect(safeImageSource(okPng)).toEqual({ kind: "inline", src: okPng });
    expect(renderToStaticMarkup(<Markdown content={`![ok](${okPng})`} />)).toContain("<img ");

    // Exceeds 2 MB
    const overBytes = `data:image/png;base64,${"A".repeat(Math.ceil(((MAX_DATA_IMAGE_BYTES + 1024) * 4) / 3))}`;
    expect(safeImageSource(overBytes)).toEqual({ kind: "too_large", reason: "bytes" });
    const overBytesHtml = renderToStaticMarkup(<Markdown content={`![big](${overBytes})`} />);
    expect(overBytesHtml).not.toContain("<img");
    expect(overBytesHtml).toContain("Image is too large to show here");

    // Exceeds 4,096 px on a side
    const overPx = fakePngDataUri(MAX_DATA_IMAGE_PX + 1, 64);
    expect(safeImageSource(overPx)).toEqual({ kind: "too_large", reason: "dimensions" });
    const overPxHtml = renderToStaticMarkup(<Markdown content={`![huge](${overPx})`} />);
    expect(overPxHtml).not.toContain("<img");
    expect(overPxHtml).toContain("Image is too large to show here");
  });

  test("strips BiDi direction tricks from Markdown text, links, notices, and company news", () => {
    const bidi = "Open [invoice\u202efdp.exe](https://example.com/a) and \u2066hello\u2069 \u200fworld";
    const html = renderToStaticMarkup(<Markdown content={bidi} />);
    expect(html).not.toMatch(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/);
    expect(html).toContain("invoicefdp.exe");

    // Cached path strips BiDi too
    const cachedHtml = renderToStaticMarkup(<Markdown content={bidi} cached />);
    expect(cachedHtml).not.toMatch(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/);

    // BiDi inside href is rejected directly and stripped before Markdown rendering
    expect(clickableWebUrl("https://example.com/\u202efoo")).toBeNull();
    expect(safeLinkUrl("https://example.com/\u202efoo")).toBeNull();
    const bidiHrefHtml = renderToStaticMarkup(<Markdown content={"[click](https://example.com/\u202efoo)"} />);
    expect(bidiHrefHtml).not.toContain("\u202e");

    // Toast notices strip BiDi
    const toast = formatToastNotice("Update ready \u202egnp.exe");
    expect(toast.text).toBe("Update ready gnp.exe");

    // Company / app news banner strips BiDi
    const banner: AppNewsBannerDto = { release: 2, words: "Release \u202efdp.exe ready", at: "2026-01-01T00:00:00.000Z" };
    const newsHtml = renderToStaticMarkup(
      <NewsAndConflicts
        news={banner}
        conflicts={[]}
        onSeeNews={() => undefined}
        onGoBackBeforeUpdate={async () => undefined}
        onDismissNews={async () => undefined}
        onResolveConflict={async () => undefined}
      />,
    );
    expect(newsHtml).not.toContain("\u202e");
    expect(newsHtml).toContain("Release fdp.exe ready");
  });

  test("flags spoofed links whose text shows another address than the link opens", () => {
    const spoofed = renderToStaticMarkup(<Markdown content="Check [https://github.com/org](https://evil.example/login)" />);
    expect(spoofed).toContain('data-spoofed-link="evil.example"');
    expect(spoofed).toContain("(evil.example)");

    const honest = renderToStaticMarkup(<Markdown content="Check [https://github.com/org](https://github.com/org)" />);
    expect(honest).not.toContain("data-spoofed-link");

    const fileLabel = renderToStaticMarkup(<Markdown content="Read [README.md](https://github.com/org/repo)" />);
    expect(fileLabel).not.toContain("data-spoofed-link");
  });

  test("an image from a local address never loads, a link to one opens with a click", () => {
    const localUrls = [
      "http://127.0.0.1:4242/api/health",
      "http://localhost:3000/admin",
      "https://sub.localhost/x",
      "http://192.168.1.1/router",
      "http://10.0.0.1/internal",
      "http://100.64.0.10:4242/secret",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]:4242/api",
      "http://printer.local/status",
    ];

    for (const url of localUrls) {
      // `http://localhost:3000` is what an agent often hands over.
      expect(safeLinkUrl(url)).toBe(url);
      expect(safeImageSource(url)).toBeUndefined();
      expect(studioImageSource(url.replace(/^http:/, "https:"))).toBeUndefined();
      expect(createViewLinkGate().request(url)).toMatchObject({ kind: "prompt" });

      const linkHtml = renderToStaticMarkup(<Markdown content={`[open](${url})`} />);
      // Markdown writes the brackets of an IPv6 address as %5B and %5D, which no address parser takes.
      if (!url.includes("[")) expect({ url, link: linkHtml.includes("<a ") }).toEqual({ url, link: true });

      const imgHtml = renderToStaticMarkup(<Markdown content={`![pic](${url})`} />);
      expect(imgHtml).not.toContain("<img");
      expect(imgHtml).not.toContain("<a ");
    }

    // Public HTTPS link and image stay allowed (image as safe link chip).
    expect(clickableWebUrl("https://example.com/page")).toBe("https://example.com/page");
    expect(safeImageSource("https://example.com/a.png")).toEqual({
      kind: "link",
      url: "https://example.com/a.png",
      host: "example.com",
    });
  });
});
