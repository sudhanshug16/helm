import { describe, expect, test } from "bun:test";
import {
  decodeSafeRasterImageDataUri,
  detectSafeImageMime,
  extractHubCompanyIconHash,
  extractHubImageHash,
  hubCompanyIconPath,
  hubImageBlobPath,
  safeImageSrc,
} from "../index";

const REAL_PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const REAL_JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const REAL_WEBP_BYTES = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

const REAL_PNG_URI = `data:image/png;base64,${Buffer.from(REAL_PNG_BYTES).toString("base64")}`;
const REAL_JPEG_URI = `data:image/jpeg;base64,${Buffer.from(REAL_JPEG_BYTES).toString("base64")}`;
const REAL_WEBP_URI = `data:image/webp;base64,${Buffer.from(REAL_WEBP_BYTES).toString("base64")}`;

describe("Shared safe image validator", () => {
  test("accepts only PNG, JPEG, and WebP verified by real magic bytes", () => {
    expect(detectSafeImageMime(REAL_PNG_BYTES)).toBe("image/png");
    expect(detectSafeImageMime(REAL_JPEG_BYTES)).toBe("image/jpeg");
    expect(detectSafeImageMime(REAL_WEBP_BYTES)).toBe("image/webp");
    expect(detectSafeImageMime(Buffer.from("<svg><script>alert(1)</script></svg>"))).toBeNull();
    expect(detectSafeImageMime(Buffer.from("GIF89a"))).toBeNull();

    expect(decodeSafeRasterImageDataUri(REAL_PNG_URI)?.mime).toBe("image/png");
    expect(decodeSafeRasterImageDataUri(REAL_JPEG_URI)?.mime).toBe("image/jpeg");
    expect(decodeSafeRasterImageDataUri(REAL_WEBP_URI)?.mime).toBe("image/webp");

    // SVG disguised as image/png must be rejected by real bytes
    const svgAsPng = `data:image/png;base64,${Buffer.from("<svg onload=alert(1)/>").toString("base64")}`;
    expect(decodeSafeRasterImageDataUri(svgAsPng)).toBeNull();

    // Real SVG and GIF data URIs are rejected
    const svgUri = `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`;
    const gifUri = `data:image/gif;base64,${Buffer.from("GIF89a").toString("base64")}`;
    expect(decodeSafeRasterImageDataUri(svgUri)).toBeNull();
    expect(decodeSafeRasterImageDataUri(gifUri)).toBeNull();

    // Oversized image is rejected
    expect(decodeSafeRasterImageDataUri(REAL_PNG_URI, { maxBytes: 4 })).toBeNull();
  });

  test("safeImageSrc allows only canonical Hub image/company-icon paths or real PNG/JPEG/WebP data URIs", () => {
    const validHash = "a".repeat(64);
    const blobPath = hubImageBlobPath(validHash);
    const iconPath = hubCompanyIconPath(validHash);
    expect(extractHubImageHash(blobPath)).toBe(validHash);
    expect(extractHubCompanyIconHash(iconPath)).toBe(validHash);
    expect(extractHubImageHash(iconPath)).toBeNull();
    expect(extractHubCompanyIconHash(blobPath)).toBeNull();

    expect(safeImageSrc(blobPath)).toBe(blobPath);
    expect(safeImageSrc(blobPath, { baseUrl: "https://hub.company.test/" })).toBe(
      `https://hub.company.test${blobPath}`,
    );
    expect(safeImageSrc(iconPath)).toBe(iconPath);
    expect(safeImageSrc(iconPath, { baseUrl: "https://hub.company.test/" })).toBe(
      `https://hub.company.test${iconPath}`,
    );
    expect(safeImageSrc(REAL_PNG_URI)).toBe(REAL_PNG_URI);

    // Rejects arbitrary /api/ paths, traversal, external URLs, SVG, and javascript:
    expect(safeImageSrc("/api/admin/users")).toBe("");
    expect(safeImageSrc("/api/approvals/apr_1/shots/0")).toBe("");
    expect(safeImageSrc(`/api/images/${validHash}?x=1`)).toBe("");
    expect(safeImageSrc(`/api/public/company-icon/${validHash}?x=1`)).toBe("");
    expect(safeImageSrc(`/api/images/../admin/users`)).toBe("");
    expect(safeImageSrc("https://evil.example.test/pixel.png")).toBe("");
    expect(safeImageSrc("javascript:alert(1)")).toBe("");
    expect(safeImageSrc(`data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`)).toBe("");
  });
});
