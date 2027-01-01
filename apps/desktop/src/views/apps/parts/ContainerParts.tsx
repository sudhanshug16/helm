import { Fragment, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, ChevronRight, X } from "lucide-react";
import type {
  AppColumnsComponent,
  AppDialogComponent,
  AppSectionComponent,
  AppTabsComponent,
  ComponentId,
} from "@helm/protocol";
import { cx } from "../../../components/ui";
import type { AppPageContext } from "./types";

/**
 * Container parts that hold nested child parts:
 * - `SectionPart`: titled/collapsible group
 * - `TabsPart`: accessible tablist with Left/Right arrow navigation
 * - `ColumnsPart`: responsive 12-col grid collapsing cleanly to 1 column below 720px
 * - `DialogPart`: trigger button opening a centered modal (full-height sheet on 420px narrow screens) with universal Escape dismiss
 */

export function SectionPart({
  ctx,
  componentId,
  component,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: AppSectionComponent;
}) {
  const [open, setOpen] = useState(!component.collapsed);
  const hasHeader = Boolean(component.title || component.description || component.collapsible);

  return (
    <section
      aria-label={component.title ?? "Section"}
      data-app-part="section"
      data-part-id={componentId}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-surface/65 p-4"
    >
      {hasHeader && (
        <header className="flex items-start gap-2">
          {component.collapsible ? (
            <button
              type="button"
              aria-expanded={open}
              className="flex min-w-0 flex-1 items-start gap-2 text-left"
              onClick={() => setOpen((o) => !o)}
            >
              <span className="mt-0.5 text-fg-3">
                {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              </span>
              <span className="min-w-0 flex-1">
                {component.title && (
                  <span className="block text-[14px] font-semibold tracking-[-0.01em] text-fg">
                    {component.title}
                  </span>
                )}
                {component.description && (
                  <span className="mt-0.5 block text-xs text-fg-2">{component.description}</span>
                )}
              </span>
            </button>
          ) : (
            <div className="min-w-0 flex-1">
              {component.title && (
                <h3 className="text-[14px] font-semibold tracking-[-0.01em] text-fg">{component.title}</h3>
              )}
              {component.description && (
                <p className="mt-0.5 text-xs text-fg-2">{component.description}</p>
              )}
            </div>
          )}
        </header>
      )}

      {open && (
        <div className="flex min-w-0 flex-col gap-4">
          {component.children.length === 0 ? (
            <p className="py-3 text-center text-xs text-fg-3">Empty section.</p>
          ) : (
            component.children.map((childId, i) => (
              <Fragment key={childId}>{ctx.renderComponent(childId, i)}</Fragment>
            ))
          )}
        </div>
      )}
    </section>
  );
}

export function TabsPart({
  ctx,
  componentId,
  component,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: AppTabsComponent;
}) {
  const baseId = useId();
  const [activeId, setActiveId] = useState<string>(() => component.tabs[0]?.id ?? "");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const activeTab = component.tabs.find((t) => t.id === activeId) ?? component.tabs[0];

  const onTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = component.tabs.length;
    if (count <= 1) return;
    let next = -1;
    if (e.key === "ArrowRight") next = (index + 1) % count;
    else if (e.key === "ArrowLeft") next = (index - 1 + count) % count;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = count - 1;
    if (next >= 0) {
      e.preventDefault();
      const target = component.tabs[next];
      if (target) {
        setActiveId(target.id);
        tabRefs.current[next]?.focus();
      }
    }
  };

  return (
    <section
      aria-label={component.label ?? "Tabs"}
      data-app-part="tabs"
      data-part-id={componentId}
      className="flex min-w-0 flex-col gap-3"
    >
      <div
        role="tablist"
        aria-label={component.label ?? "Sections"}
        className="flex items-center gap-1 overflow-x-auto border-b border-line pb-px"
      >
        {component.tabs.map((tab, i) => {
          const selected = tab.id === activeTab?.id;
          return (
            <button
              key={tab.id}
              ref={(el) => {
                tabRefs.current[i] = el;
              }}
              id={`${baseId}-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`${baseId}-panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setActiveId(tab.id)}
              onKeyDown={(e) => onTabKeyDown(e, i)}
              className={cx(
                "relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-t-md px-3 text-xs font-medium transition-colors",
                selected
                  ? "text-fg after:absolute after:inset-x-1 after:bottom-0 after:h-[2px] after:rounded-full after:bg-fg"
                  : "text-fg-3 hover:text-fg-2",
              )}
            >
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {activeTab && (
        <div
          id={`${baseId}-panel-${activeTab.id}`}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-${activeTab.id}`}
          className="flex min-w-0 flex-col gap-4"
        >
          {activeTab.children.length === 0 ? (
            <p className="py-4 text-center text-xs text-fg-3">Nothing in {activeTab.label} yet.</p>
          ) : (
            activeTab.children.map((childId, i) => (
              <Fragment key={childId}>{ctx.renderComponent(childId, i)}</Fragment>
            ))
          )}
        </div>
      )}
    </section>
  );
}

export function ColumnsPart({
  ctx,
  componentId,
  component,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: AppColumnsComponent;
}) {
  const stack = ctx.containerWidth > 0 && ctx.containerWidth < 720;
  const totalSpan = component.columns.reduce((sum, col) => sum + (col.span ?? 1), 0) || 1;
  // Compact stat-only rows stay side-by-side on narrow screens so primary data stays above the fold.
  const allSingleStats =
    component.columns.length >= 2 &&
    component.columns.length <= 3 &&
    component.columns.every((col) => {
      if (col.children.length !== 1) return false;
      const child = ctx.doc.components[col.children[0]!];
      return child?.type === "widget" && child.kind === "stat";
    });

  return (
    <div
      data-app-part="columns"
      data-part-id={componentId}
      className={cx(
        "grid min-w-0",
        stack && allSingleStats
          ? component.columns.length === 3
            ? "grid-cols-3 gap-2"
            : "grid-cols-2 gap-2.5"
          : stack
            ? "grid-cols-1 gap-4"
            : "gap-4",
      )}
      style={
        stack
          ? undefined
          : {
              gridTemplateColumns: component.columns
                .map((col) => `minmax(0, ${((col.span ?? 1) / totalSpan) * 12}fr)`)
                .join(" "),
            }
      }
    >
      {component.columns.map((col) => (
        <div key={col.id} className="flex h-full min-w-0 flex-col gap-4">
          {col.children.map((childId, i) => (
            <div key={childId} className={allSingleStats ? "h-full" : undefined}>
              {ctx.renderComponent(childId, i)}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function DialogPart({
  ctx,
  componentId,
  component,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: AppDialogComponent;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const narrow = ctx.containerWidth > 0 && ctx.containerWidth < 560;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      triggerRef.current?.focus({ preventScroll: true });
    };
  }, [open]);

  const tone = component.triggerTone ?? "neutral";
  const btnCls = cx(
    "btn h-8 w-fit px-3 text-xs",
    tone === "accent" ? "btn-primary" : tone === "danger" ? "btn-danger" : "",
  );

  return (
    <div data-app-part="dialog" data-part-id={componentId} className="flex flex-col">
      <button
        ref={triggerRef}
        type="button"
        className={btnCls}
        onClick={() => setOpen(true)}
      >
        {component.triggerLabel ?? component.title}
      </button>

      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={component.title}
          data-app-dialog-open={componentId}
          className={cx(
            "fixed inset-0 z-50 flex bg-scrim backdrop-blur-[3px] animate-fade-in",
            narrow ? "items-stretch justify-stretch p-0" : "items-center justify-center p-4",
          )}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setOpen(false);
          }}
        >
          <div
            className={cx(
              "flex flex-col overflow-hidden border border-line-2 bg-raised text-fg shadow-pop animate-pop-in",
              narrow
                ? "h-full w-full rounded-none border-0"
                : "max-h-[min(760px,calc(100vh-48px))] w-full max-w-[640px] rounded-xl",
            )}
          >
            <header className="flex items-start gap-3 border-b border-line px-5 py-4">
              <div className="min-w-0 flex-1">
                <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-fg">{component.title}</h2>
                {component.description && (
                  <p className="mt-0.5 text-xs text-fg-2">{component.description}</p>
                )}
              </div>
              <button
                type="button"
                className="icon-btn -mr-1.5 -mt-0.5"
                aria-label="Close"
                onClick={() => setOpen(false)}
              >
                <X size={15} />
              </button>
            </header>
            <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
              {component.children.map((childId, i) => (
                <Fragment key={childId}>{ctx.renderComponent(childId, i)}</Fragment>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
