import { useEffect, useRef, useState } from "react";
import { ChevronDown, ListFilter, Search, X } from "lucide-react";
import type { ComponentId, StudioFilterInput, StudioFiltersComponent, StudioScalar } from "@helm/protocol";
import { cx } from "../../../components/ui";
import type { AppPageContext } from "./types";

/**
 * Server-backed filter bar.
 *
 * Key invariant (measured in tests): typing in a text/number filter NEVER drops a letter.
 * Local controlled state owns the input while the user is typing; parent state syncs in ONLY
 * on explicit external resets (e.g. clicking Clear) and never overwrites in-flight keystrokes.
 */

const scalarOf = (value: unknown): StudioScalar | undefined =>
  value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? value
    : undefined;

/** Pluralize a filter label cleanly for "All …" placeholder options ("Zone" -> "All zones", "Status" -> "All statuses"). */
function allOptionLabel(label: string): string {
  const lower = label.trim().toLowerCase();
  if (!lower) return "All";
  if (/(?:status|class|address|bus|box|batch|branch|watch|dish)$/.test(lower)) return `All ${lower}es`;
  if (/[^aeiou]y$/.test(lower)) return `All ${lower.slice(0, -1)}ies`;
  if (lower.endsWith("s")) return `All ${lower}`;
  return `All ${lower}s`;
}

export function FilterPart({
  ctx,
  componentId,
  component,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: StudioFiltersComponent;
}) {
  const [resetEpoch, setResetEpoch] = useState(0);
  const values = ctx.filters[componentId] ?? {};
  const activeCount = Object.values(values).filter(
    (v) => v !== "" && v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0),
  ).length;

  if (component.fields.length === 0) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-dashed border-line-2 px-3 py-2 text-xs text-fg-3">
        <ListFilter size={13} aria-hidden />
        <span>No filters set up yet.</span>
      </div>
    );
  }

  return (
    <div
      role="search"
      aria-label="Filters"
      data-app-part="filters"
      data-part-id={componentId}
      className="flex flex-wrap items-center gap-2"
    >
      {component.fields.map((field) => (
        <FilterField
          key={field.id ?? field.key}
          field={field}
          externalValue={scalarOf(values[field.key])}
          resetEpoch={resetEpoch}
          onChange={(val, debounce) => ctx.setFilterValue(componentId, field.key, val, { debounce })}
        />
      ))}
      {activeCount > 0 && (
        <button
          type="button"
          className="btn btn-ghost h-8 px-2.5 text-xs text-fg-2"
          onClick={() => {
            setResetEpoch((n) => n + 1);
            ctx.clearFilters(componentId);
          }}
        >
          <X size={13} aria-hidden />
          Clear{activeCount > 1 ? ` (${activeCount})` : ""}
        </button>
      )}
    </div>
  );
}

function FilterField({
  field,
  externalValue,
  resetEpoch,
  onChange,
}: {
  field: StudioFilterInput;
  externalValue: StudioScalar | undefined;
  resetEpoch: number;
  onChange: (value: StudioScalar | undefined, debounce: boolean) => void;
}) {
  const toText = (v: StudioScalar | undefined) => (v === undefined || v === null ? "" : String(v));
  const [localText, setLocalText] = useState(() => toText(externalValue));
  const focusedRef = useRef(false);

  // Sync external clears/changes only when the input isn't actively being typed into, OR on explicit resetEpoch bump.
  useEffect(() => {
    setLocalText(toText(externalValue));
  }, [resetEpoch]);

  useEffect(() => {
    if (!focusedRef.current) {
      const next = toText(externalValue);
      setLocalText((cur) => (cur === next ? cur : next));
    }
  }, [externalValue]);

  const inputBase =
    "h-8 rounded-lg border border-line bg-field text-sm text-fg outline-none transition-[border-color,box-shadow] hover:border-line-2 focus:border-line-2 focus:shadow-[0_0_0_3px_var(--c-line)]";

  if (field.input === "select") {
    const valStr = toText(externalValue);
    return (
      <label className="relative inline-flex items-center">
        <span className="sr-only">{field.label}</span>
        <select
          aria-label={field.label}
          className={cx(
            inputBase,
            "max-w-[220px] appearance-none pr-7 pl-2.5",
            valStr === "" ? "text-fg-2" : "font-medium text-fg",
          )}
          value={valStr}
          onChange={(e) => {
            const raw = e.target.value;
            const opt = field.options?.find((o) => String(o.value) === raw);
            onChange(raw === "" ? undefined : (opt?.value ?? raw), false);
          }}
        >
          <option value="">{allOptionLabel(field.label)}</option>
          {field.options?.map((opt) => (
            <option key={String(opt.value)} value={String(opt.value)}>
              {opt.label}
            </option>
          ))}
        </select>
        <ChevronDown size={13} className="pointer-events-none absolute right-2 text-fg-3" aria-hidden />
      </label>
    );
  }

  if (field.input === "date") {
    return (
      <label className="inline-flex items-center gap-1.5 text-xs text-fg-2">
        <span className="font-medium text-fg-3">{field.label}</span>
        <input
          type="date"
          aria-label={field.label}
          className={cx(inputBase, "w-[144px] px-2.5 text-xs")}
          value={localText}
          onFocus={() => {
            focusedRef.current = true;
          }}
          onBlur={() => {
            focusedRef.current = false;
          }}
          onChange={(e) => {
            const v = e.target.value;
            setLocalText(v);
            onChange(v || undefined, false);
          }}
        />
      </label>
    );
  }

  if (field.input === "number") {
    return (
      <label className="inline-flex items-center">
        <span className="sr-only">{field.label}</span>
        <input
          type="number"
          inputMode="decimal"
          aria-label={field.label}
          placeholder={field.label}
          className={cx(inputBase, "w-[124px] px-2.5 text-right tnum placeholder:text-left placeholder:text-fg-3")}
          value={localText}
          onFocus={() => {
            focusedRef.current = true;
          }}
          onBlur={() => {
            focusedRef.current = false;
          }}
          onChange={(e) => {
            const v = e.target.value;
            setLocalText(v);
            const n = Number(v);
            onChange(v === "" || !Number.isFinite(n) ? undefined : n, true);
          }}
        />
      </label>
    );
  }

  return (
    <label className="relative inline-flex min-w-[168px] flex-1 items-center sm:max-w-[260px]">
      <span className="sr-only">{field.label}</span>
      <Search size={13} className="pointer-events-none absolute left-2.5 text-fg-3" aria-hidden />
      <input
        type="search"
        aria-label={field.label}
        placeholder={field.label}
        className={cx(inputBase, "w-full pr-7 pl-8 placeholder:text-fg-3")}
        value={localText}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onBlur={() => {
          focusedRef.current = false;
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && localText) {
            e.preventDefault();
            e.stopPropagation();
            setLocalText("");
            onChange(undefined, false);
          }
        }}
        onChange={(e) => {
          const v = e.target.value;
          setLocalText(v);
          onChange(v === "" ? undefined : v, true);
        }}
      />
      {localText && (
        <button
          type="button"
          className="icon-btn absolute right-1 size-6"
          aria-label={`Clear ${field.label}`}
          onClick={() => {
            setLocalText("");
            onChange(undefined, false);
          }}
        >
          <X size={12} />
        </button>
      )}
    </label>
  );
}
