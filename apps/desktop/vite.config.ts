import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { SANDBOX_SHELL_HEADERS } from "../../packages/protocol/src/chat-ui";

/** Production CSP for Helm's pages; the dev server needs inline HMR scripts, so it only applies to builds. */
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob: http: https:", "media-src 'self' data: blob: http: https:", "font-src 'self' data:",
  "connect-src 'self' http: https: ws: wss:", "frame-src 'self'", "object-src 'none'", "form-action 'none'", "base-uri 'none'",
].join("; ");

const contentSecurityPolicy = (): Plugin => ({
  name: "helm-csp",
  apply: "build",
  transformIndexHtml: () => [{ tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: CSP }, injectTo: "head-prepend" }],
});

/** Match helmd's sandbox shell headers (`content-security-policy` + `connection-allowlist: ()`) in dev and preview servers. */
const sandboxShellHeaders = (): Plugin => {
  const applyHeaders = (
    req: { url?: string },
    res: { setHeader(name: string, value: string): void },
    next: () => void,
  ) => {
    const pathname = (req.url ?? "").split("?", 1)[0] ?? "";
    if (pathname === "/app-sandbox.html" || pathname.endsWith("/app-sandbox.html")) {
      for (const [name, value] of Object.entries(SANDBOX_SHELL_HEADERS)) {
        res.setHeader(name, value);
      }
    }
    next();
  };
  return {
    name: "helm-sandbox-shell-headers",
    configureServer(server) {
      server.middlewares.use(applyHeaders);
    },
    configurePreviewServer(server) {
      server.middlewares.use(applyHeaders);
    },
  };
};

/**
 * Hidden source maps only when they will be uploaded to Sentry (release builds with
 * `SENTRY_AUTH_TOKEN`): `.map` files are written without a `//# sourceMappingURL`
 * comment and the release workflow deletes them before packaging.
 */
const sourcemap = process.env.SENTRY_AUTH_TOKEN?.trim() ? "hidden" as const : false;

export default defineConfig({
  // Relative asset URLs so helmd can serve `dist/index.html` under `/app/`.
  base: "./",
  plugins: [react(), tailwindcss(), contentSecurityPolicy(), sandboxShellHeaders()],
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/resources/bin/**", "**/resources/web/**"] },
  },
  build: {
    target: ["es2022", "chrome120"],
    sourcemap,
    rollupOptions: {
      input: ["index.html"],
      output: {
        manualChunks(id) {
          if (id.includes("/node_modules/zod/")) return "schema";
          if (id.includes("/node_modules/react-dom/") || id.includes("/node_modules/react/")) return "react";
        },
      },
    },
  },
});
