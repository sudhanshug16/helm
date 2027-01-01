import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { AppDoc, AppsPageResult, PageId } from "@helm/protocol";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import { AppPageView } from "./AppPageView";

interface LookPayload {
  doc: AppDoc;
  pageId: PageId;
  pageResult: AppsPageResult;
  theme: "light" | "dark";
  crop?: boolean;
}

function AppLookHost({ nonce }: { nonce: string }) {
  const [payload, setPayload] = useState<LookPayload | null>(null);
  const [error, setError] = useState<string>();

  useEffect(() => {
    (window as unknown as { __helmLookUntrusted?: boolean }).__helmLookUntrusted = true;
    let active = true;
    fetch(`/__look-data/${encodeURIComponent(nonce)}`, { cache: "no-store" })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<LookPayload>;
      })
      .then((data) => {
        if (!active) return;
        document.documentElement.dataset.theme = data.theme === "dark" ? "dark" : "light";
        setPayload(data);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
        document.documentElement.dataset.appLookReady = "error";
      });
    return () => {
      active = false;
    };
  }, [nonce]);

  // Signal ready only AFTER React has committed AppPageView and fonts/layout have settled.
  useEffect(() => {
    if (!payload) return;
    let active = true;
    let raf1 = 0;
    let raf2 = 0;
    const finish = () => {
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          if (active) document.documentElement.dataset.appLookReady = "1";
        });
      });
    };
    const fontsReady = document.fonts?.ready;
    if (fontsReady && typeof fontsReady.then === "function") {
      void Promise.race([fontsReady, new Promise((r) => setTimeout(r, 400))]).then(() => {
        if (active) finish();
      });
    } else {
      finish();
    }
    return () => {
      active = false;
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [payload]);

  if (error) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-canvas p-6 text-sm text-bad">
        Could not load app preview: {error}
      </div>
    );
  }
  if (!payload) {
    return <div className="flex h-screen w-screen bg-canvas" />;
  }

  if (payload.crop) {
    return (
      <div
        className="flex w-full flex-col bg-canvas text-fg"
        data-app-look-real
        data-app-look-content
      >
        <AppPageView
          doc={payload.doc}
          pageId={payload.pageId}
          initialData={payload.pageResult}
          mode="use"
          embedded
        />
      </div>
    );
  }

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-canvas text-fg" data-app-look-real>
      <AppPageView
        doc={payload.doc}
        pageId={payload.pageId}
        initialData={payload.pageResult}
        mode="use"
      />
    </div>
  );
}

export function mountAppLook(root: HTMLElement, nonce: string): void {
  createRoot(root).render(
    <ErrorBoundary>
      <AppLookHost nonce={nonce} />
    </ErrorBoundary>,
  );
}
