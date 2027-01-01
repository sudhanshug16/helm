import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Check, ChevronDown, FileUp, Image as ImageIcon, Search, Upload, X } from "lucide-react";
import {
  appActionId,
  readField,
  type AppFormComponent,
  type AppFormField,
  type ComponentId,
  type StudioOption,
  type StudioRow,
} from "@helm/protocol";
import { cx, Spinner } from "../../../components/ui";
import { formatRemoteFieldValue, useFieldFormDraft } from "../../../lib/drafts";
import { cleanPlainError } from "./format";
import { InlineActionErrorBar } from "./PartErrorCard";
import type { AppPageContext } from "./types";

/**
 * Form part built from `AppFormComponent`:
 * - Help text below fields, required indicators, inline field-level errors (`AppsActionResult.fieldErrors`)
 * - Searchable record picker (`input: "record"`) querying live records or filtering options cleanly
 * - File & photo upload inputs with preview, size label, and clear button (base64 payload for <=10MB)
 * - Preserves all user-typed values on error; routes through `ctx.runAction` (confirmation + unforgeable summary + requestId)
 */

interface UploadedFilePayload {
  name: string;
  mimeType: string;
  size: number;
  dataBase64: string;
  previewUrl?: string;
}

function escapeAttr(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&");
}

function initialFormValues(component: AppFormComponent, record?: StudioRow): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of component.fields) {
    const fromRecord = record ? readField(record, field.name) : undefined;
    if (fromRecord !== undefined && fromRecord !== null) {
      out[field.name] = fromRecord;
    } else if (field.defaultValue !== undefined) {
      out[field.name] = field.defaultValue;
    } else if (field.input === "boolean") {
      out[field.name] = false;
    } else if (field.input === "multiselect") {
      out[field.name] = [];
    } else {
      out[field.name] = "";
    }
  }
  return out;
}

export function FormPart({
  ctx,
  componentId,
  component: form,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: AppFormComponent;
}) {
  const formId = useId();
  const recordSource = form.record ? ctx.getSource(form.record) : undefined;
  const record = recordSource?.rows[0];
  const savedValues = useMemo(() => initialFormValues(form, record), [form, record]);
  const paramsKey = useMemo(() => {
    const entries = Object.entries(ctx.params).sort(([a], [b]) => a.localeCompare(b));
    return entries.length ? JSON.stringify(entries) : "";
  }, [ctx.params]);
  const draftKey = `app.form.${ctx.doc.id}.${ctx.pageId}.${componentId}${paramsKey ? `.${paramsKey}` : ""}`;
  const draftOwner = useMemo(
    () => ({ appId: ctx.doc.id, ...(ctx.company ? { company: ctx.company } : {}) }),
    [ctx.company, ctx.doc.id],
  );
  const { values, remoteChanges, setField: setDraftField, useRemoteValue, clearSubmitted } = useFieldFormDraft(
    draftKey,
    savedValues,
    { savedReady: !form.record || Boolean(record), owner: draftOwner },
  );

  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);

  const setField = (name: string, value: unknown) => {
    setDraftField(name, value);
    setFieldErrors((prev) => {
      if (!prev[name]) return prev;
      const next = { ...prev };
      delete next[name];
      return next;
    });
    if (savedMessage) setSavedMessage(null);
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitting) return;

    // Validate required fields locally first and move focus to the first missing field.
    const missing: Record<string, string> = {};
    for (const field of form.fields) {
      if (!field.required) continue;
      const v = values[field.name];
      const empty =
        v === undefined ||
        v === null ||
        v === "" ||
        (Array.isArray(v) && v.length === 0);
      if (empty) {
        missing[field.name] = `${field.label} is required.`;
      }
    }
    if (Object.keys(missing).length > 0) {
      setFieldErrors(missing);
      const firstKey = Object.keys(missing)[0];
      if (firstKey) {
        const el = formRef.current?.querySelector<HTMLElement>(`[data-form-field="${escapeAttr(firstKey)}"]`);
        el?.focus({ preventScroll: false });
      }
      return;
    }

    // Assemble payload: fixedInput + user values (converting file payloads cleanly).
    const payload: Record<string, unknown> = {};
    for (const [k, spec] of Object.entries(form.fixedInput ?? {})) {
      if ("const" in spec) payload[k] = spec.const;
      else if ("param" in spec) payload[k] = ctx.params[spec.param];
      else if ("row" in spec && record) payload[k] = readField(record, spec.row);
    }
    for (const field of form.fields) {
      const raw = values[field.name];
      if (raw === "" || raw === undefined) continue;
      if (field.input === "number") {
        const n = typeof raw === "number" ? raw : Number(raw);
        if (Number.isFinite(n)) payload[field.name] = n;
      } else if ((field.input === "file" || field.input === "photo") && raw && typeof raw === "object") {
        const f = raw as UploadedFilePayload;
        payload[field.name] = { name: f.name, mimeType: f.mimeType, size: f.size, dataBase64: f.dataBase64 };
      } else {
        payload[field.name] = raw;
      }
    }

    const submittedSnapshot = { ...values };
    setSubmitting(true);
    setFieldErrors({});
    setSavedMessage(null);
    try {
      const submitBtn = formRef.current?.querySelector<HTMLButtonElement>('button[type="submit"]');
      const actionKey = appActionId({ kind: "form", componentId });
      if (!actionKey) return;
      const result = await ctx.runAction({
        actionKey,
        label: form.submitLabel ?? "Save",
        anchor: `form:${componentId}`,
        componentId,
        actionDef: {
          label: form.submitLabel ?? form.title ?? "Save",
          connection: form.connection,
          tool: form.tool,
          input: {},
          ...(form.confirm ? { confirm: form.confirm } : {}),
          ...(form.after ? { after: form.after } : {}),
        },
        args: payload,
        ...(record ? { row: record } : {}),
        confirmHint: {
          title: form.confirm?.title ?? `${form.submitLabel ?? form.title ?? "Submit"}?`,
          ...(form.confirm?.message ? { message: form.confirm.message } : {}),
          confirmLabel: form.confirm?.confirmLabel ?? form.submitLabel ?? "Save",
          tone: "accent",
        },
        triggerEl: submitBtn,
      });

      if (result?.fieldErrors && Object.keys(result.fieldErrors).length > 0) {
        setFieldErrors(result.fieldErrors);
        const firstKey = Object.keys(result.fieldErrors)[0];
        if (firstKey) {
          const el = formRef.current?.querySelector<HTMLElement>(`[data-form-field="${escapeAttr(firstKey)}"]`);
          el?.focus({ preventScroll: false });
        }
      } else if (result?.status === "done") {
        clearSubmitted(submittedSnapshot);
        setSavedMessage(form.after?.say ?? result.message ?? "Saved.");
      } else if (result?.status === "dry_run") {
        setSavedMessage("Trying out: nothing was sent.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const formError = ctx.getAnchorError(`form:${componentId}`);

  return (
    <form
      ref={formRef}
      noValidate
      onSubmit={(e) => void handleSubmit(e)}
      data-app-part="form"
      data-part-id={componentId}
      className="flex flex-col gap-4 rounded-xl border border-line bg-surface p-5 shadow-card"
    >
      {(form.title || form.description) && (
        <header className="flex flex-col gap-1 border-b border-line pb-3">
          {form.title && <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-fg">{form.title}</h3>}
          {form.description && <p className="text-xs leading-relaxed text-fg-2">{form.description}</p>}
        </header>
      )}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {form.fields.map((field) => {
          const fullWidth =
            field.input === "textarea" ||
            field.input === "multiselect" ||
            field.input === "file" ||
            field.input === "photo";
          const error = fieldErrors[field.name];
          const hasRemoteChange = Object.prototype.hasOwnProperty.call(remoteChanges, field.name);
          const remoteValue = hasRemoteChange ? remoteChanges[field.name] : undefined;
          return (
            <div key={field.id} className={cx("flex min-w-0 flex-col gap-1.5", fullWidth && "md:col-span-2")}>
              <FormFieldControl
                ctx={ctx}
                id={`${formId}-${field.name}`}
                field={field}
                value={values[field.name]}
                error={error}
                onChange={(v) => setField(field.name, v)}
              />
              {hasRemoteChange && (
                <p
                  data-field-remote-change={field.name}
                  className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-fg-3"
                >
                  <span className="min-w-0 truncate">
                    Updated elsewhere: <span className="font-medium text-fg-2">{formatRemoteFieldValue(remoteValue)}</span>
                  </span>
                  <button
                    type="button"
                    data-use-remote-value={field.name}
                    className="shrink-0 font-medium text-fg underline-offset-2 hover:underline"
                    onClick={() => useRemoteValue(field.name)}
                  >
                    Use it
                  </button>
                </p>
              )}
            </div>
          );
        })}
      </div>

      {formError && (
        <InlineActionErrorBar
          ctx={ctx}
          error={formError}
          onDismiss={() => ctx.clearAnchorError(formError.anchor)}
        />
      )}

      {savedMessage && (
        <div
          role="status"
          data-form-saved
          className="flex items-center gap-2 rounded-lg bg-ok-soft px-3 py-2 text-xs font-medium text-ok"
        >
          <Check size={14} aria-hidden />
          <span>{savedMessage}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
        <button type="submit" className="btn btn-primary h-8 px-4 text-xs" disabled={submitting}>
          {submitting && <Spinner size={12} />}
          {form.submitLabel ?? "Save"}
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Individual Form Field Controls
// ---------------------------------------------------------------------------

function FormFieldControl({
  ctx,
  id,
  field,
  value,
  error,
  onChange,
}: {
  ctx: AppPageContext;
  id: string;
  field: AppFormField;
  value: unknown;
  error?: string;
  onChange: (value: unknown) => void;
}) {
  const helpId = field.help ? `${id}-help` : undefined;
  const errId = error ? `${id}-error` : undefined;
  const describedBy = [errId, helpId].filter(Boolean).join(" ") || undefined;

  const inputCls = cx(
    "field text-sm",
    error && "border-bad focus:border-bad focus:shadow-[0_0_0_3px_var(--c-bad-soft)]",
  );

  const labelEl = (
    <label htmlFor={id} className="flex items-baseline gap-1 text-xs font-medium text-fg-2">
      <span>{field.label}</span>
      {field.required && (
        <span className="text-bad" aria-hidden>
          *
        </span>
      )}
    </label>
  );

  const footer = (
    <>
      {error && (
        <p id={errId} role="alert" data-field-error={field.name} className="text-xs font-medium text-bad">
          {cleanPlainError(error)}
        </p>
      )}
      {field.help && (
        <p id={helpId} className="text-2xs leading-relaxed text-fg-3">
          {field.help}
        </p>
      )}
    </>
  );

  switch (field.input) {
    case "boolean": {
      const checked = Boolean(value);
      return (
        <>
          <div className="flex items-center justify-between gap-3 rounded-lg border border-line bg-field px-3 py-2">
            <label htmlFor={id} className="text-xs font-medium text-fg">
              {field.label}
              {field.required && <span className="ml-1 text-bad">*</span>}
            </label>
            <button
              id={id}
              type="button"
              role="switch"
              aria-checked={checked}
              aria-describedby={describedBy}
              data-form-field={field.name}
              onClick={() => onChange(!checked)}
              className={cx(
                "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors",
                checked ? "bg-primary" : "bg-active shadow-[inset_0_0_0_1px_var(--c-line-2)]",
              )}
            >
              <span
                className={cx(
                  "inline-block size-3.5 rounded-full transition-transform",
                  checked ? "translate-x-[18px] bg-primary-ink" : "translate-x-[3px] bg-fg-2",
                )}
              />
            </button>
          </div>
          {footer}
        </>
      );
    }

    case "textarea":
      return (
        <>
          {labelEl}
          <textarea
            id={id}
            rows={3}
            data-form-field={field.name}
            aria-invalid={Boolean(error) || undefined}
            aria-describedby={describedBy}
            placeholder={field.placeholder}
            className={cx(inputCls, "min-h-[84px] py-2")}
            value={value === undefined || value === null ? "" : String(value)}
            onChange={(e) => onChange(e.target.value)}
          />
          {footer}
        </>
      );

    case "number":
      return (
        <>
          {labelEl}
          <input
            id={id}
            type="number"
            inputMode="decimal"
            data-form-field={field.name}
            aria-invalid={Boolean(error) || undefined}
            aria-describedby={describedBy}
            placeholder={field.placeholder}
            className={cx(inputCls, "tnum")}
            value={value === undefined || value === null ? "" : String(value)}
            onChange={(e) => onChange(e.target.value)}
          />
          {footer}
        </>
      );

    case "date":
      return (
        <>
          {labelEl}
          <input
            id={id}
            type="date"
            data-form-field={field.name}
            aria-invalid={Boolean(error) || undefined}
            aria-describedby={describedBy}
            className={inputCls}
            value={value === undefined || value === null ? "" : String(value)}
            onChange={(e) => onChange(e.target.value)}
          />
          {footer}
        </>
      );

    case "datetime":
      return (
        <>
          {labelEl}
          <input
            id={id}
            type="datetime-local"
            data-form-field={field.name}
            aria-invalid={Boolean(error) || undefined}
            aria-describedby={describedBy}
            className={inputCls}
            value={value === undefined || value === null ? "" : String(value)}
            onChange={(e) => onChange(e.target.value)}
          />
          {footer}
        </>
      );

    case "select":
      return (
        <>
          {labelEl}
          <SearchableSelect
            id={id}
            field={field}
            value={value}
            options={field.options ?? []}
            error={error}
            describedBy={describedBy}
            onChange={onChange}
          />
          {footer}
        </>
      );

    case "multiselect": {
      const selected = Array.isArray(value) ? value.map(String) : [];
      const options = field.options ?? [];
      return (
        <>
          {labelEl}
          <div
            data-form-field={field.name}
            className={cx(
              "flex flex-wrap gap-1.5 rounded-lg border bg-field p-2",
              error ? "border-bad" : "border-line",
            )}
          >
            {options.map((opt) => {
              const s = String(opt.value);
              const active = selected.includes(s);
              return (
                <button
                  key={s}
                  type="button"
                  aria-pressed={active}
                  className={cx(
                    "inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-xs font-medium transition-colors",
                    active
                      ? "bg-primary text-primary-ink"
                      : "bg-surface text-fg-2 shadow-[inset_0_0_0_1px_var(--c-line)] hover:text-fg",
                  )}
                  onClick={() => {
                    const next = active ? selected.filter((x) => x !== s) : [...selected, s];
                    onChange(next);
                  }}
                >
                  {active && <Check size={11} aria-hidden />}
                  {opt.label}
                </button>
              );
            })}
            {options.length === 0 && <span className="text-xs text-fg-3">No choices available.</span>}
          </div>
          {footer}
        </>
      );
    }

    case "record":
      return (
        <>
          {labelEl}
          <RecordSearchPicker
            ctx={ctx}
            id={id}
            field={field}
            value={value}
            error={error}
            describedBy={describedBy}
            onChange={onChange}
          />
          {footer}
        </>
      );

    case "file":
    case "photo":
      return (
        <>
          {labelEl}
          <FileUploadControl
            id={id}
            field={field}
            value={value as UploadedFilePayload | string | undefined}
            error={error}
            describedBy={describedBy}
            onChange={onChange}
          />
          {footer}
        </>
      );

    case "text":
    default:
      return (
        <>
          {labelEl}
          <input
            id={id}
            type="text"
            data-form-field={field.name}
            aria-invalid={Boolean(error) || undefined}
            aria-describedby={describedBy}
            placeholder={field.placeholder}
            className={inputCls}
            value={value === undefined || value === null ? "" : String(value)}
            onChange={(e) => onChange(e.target.value)}
          />
          {footer}
        </>
      );
  }
}

// ---------------------------------------------------------------------------
// Searchable Select (upgrades automatically when options > 6)
// ---------------------------------------------------------------------------

function SearchableSelect({
  id,
  field,
  value,
  options,
  error,
  describedBy,
  onChange,
}: {
  id: string;
  field: AppFormField;
  value: unknown;
  options: readonly StudioOption[];
  error?: string;
  describedBy?: string;
  onChange: (value: unknown) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  if (options.length <= 6) {
    return (
      <select
        id={id}
        data-form-field={field.name}
        aria-invalid={Boolean(error) || undefined}
        aria-describedby={describedBy}
        className={cx("field text-sm", error && "border-bad")}
        value={value === undefined || value === null ? "" : String(value)}
        onChange={(e) => {
          const raw = e.target.value;
          const opt = options.find((o) => String(o.value) === raw);
          onChange(raw === "" ? "" : (opt?.value ?? raw));
        }}
      >
        <option value="">{field.placeholder ?? `Choose ${field.label.toLowerCase()}…`}</option>
        {options.map((opt) => (
          <option key={String(opt.value)} value={String(opt.value)}>
            {opt.label}
          </option>
        ))}
      </select>
    );
  }

  const current = options.find((o) => String(o.value) === String(value ?? ""));
  const filtered = query.trim()
    ? options.filter((o) => o.label.toLowerCase().includes(query.trim().toLowerCase()))
    : options;

  return (
    <div ref={containerRef} className="relative">
      <button
        id={id}
        type="button"
        data-form-field={field.name}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-invalid={Boolean(error) || undefined}
        aria-describedby={describedBy}
        className={cx("field flex items-center justify-between text-left text-sm", error && "border-bad")}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={cx("truncate", !current && "text-fg-3")}>
          {current ? current.label : (field.placeholder ?? `Choose ${field.label.toLowerCase()}…`)}
        </span>
        <ChevronDown size={13} className="shrink-0 text-fg-3" aria-hidden />
      </button>

      {open && (
        <div className="absolute right-0 left-0 z-30 mt-1 overflow-hidden rounded-xl border border-line-2 bg-raised shadow-pop animate-pop-in">
          <div className="flex items-center gap-2 border-b border-line px-2.5 py-1.5">
            <Search size={13} className="shrink-0 text-fg-3" aria-hidden />
            <input
              type="search"
              autoFocus
              placeholder="Search…"
              aria-label={`Search ${field.label}`}
              className="w-full bg-transparent text-xs text-fg outline-none placeholder:text-fg-3"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <ul role="listbox" className="max-h-52 overflow-y-auto py-1">
            {filtered.length === 0 ? (
              <li className="px-3 py-2 text-xs text-fg-3">No matches.</li>
            ) : (
              filtered.map((opt) => {
                const selected = String(opt.value) === String(value ?? "");
                return (
                  <li key={String(opt.value)}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={cx(
                        "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-hover",
                        selected ? "font-medium text-fg" : "text-fg-2",
                      )}
                      onClick={() => {
                        onChange(opt.value);
                        setOpen(false);
                        setQuery("");
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                      {selected && <Check size={12} className="shrink-0 text-ok" />}
                    </button>
                  </li>
                );
              })
            )}
          </ul>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Record Search Picker (`input: "record"`)
// ---------------------------------------------------------------------------

function RecordSearchPicker({
  ctx,
  id,
  field,
  value,
  error,
  describedBy,
  onChange,
}: {
  ctx: AppPageContext;
  id: string;
  field: AppFormField;
  value: unknown;
  error?: string;
  describedBy?: string;
  onChange: (value: unknown) => void;
}) {
  const [open, setOpen] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [items, setItems] = useState<StudioOption[]>(field.options ?? []);
  const [loading, setLoading] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [selectedLabel, setSelectedLabel] = useState<string>("");
  const containerRef = useRef<HTMLDivElement>(null);
  const seqRef = useRef(0);

  // Close on outside click or Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  // Query live lookup records via `api.autoPage` when opened or searched.
  useEffect(() => {
    if (!open || !field.lookup || !ctx.api) return;
    const lookup = field.lookup;
    const seq = ++seqRef.current;
    const timer = setTimeout(() => {
      setLoading(true);
      void ctx.api!
        .autoPage({
          connection: lookup.connection,
          resource: lookup.resource,
          kind: "list",
          ...(searchText.trim() ? { filters: { search: searchText.trim() } } : {}),
          page: 1,
        })
        .then((res) => {
          if (seq !== seqRef.current) return;
          const firstSource = Object.values(res.sources)[0];
          const rows = (firstSource?.rows ?? []) as StudioRow[];
          const valField = lookup.valueField ?? "id";
          const opts: StudioOption[] = [];
          for (const row of rows) {
            const val = readField(row, valField);
            const lbl = readField(row, lookup.labelField);
            if ((typeof val === "string" || typeof val === "number") && val !== "") {
              opts.push({
                value: val,
                label: lbl !== undefined && lbl !== null && lbl !== "" ? String(lbl) : String(val),
              });
            }
          }
          setItems(opts);
          setHighlightIdx(0);
        })
        .catch(() => {
          if (seq !== seqRef.current) return;
        })
        .finally(() => {
          if (seq === seqRef.current) setLoading(false);
        });
    }, searchText ? 160 : 0);
    return () => clearTimeout(timer);
  }, [ctx.api, field.lookup, open, searchText]);

  const filtered = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) => item.label.toLowerCase().includes(q) || String(item.value).toLowerCase().includes(q),
    );
  }, [items, searchText]);

  const currentOpt = items.find((o) => String(o.value) === String(value ?? ""));
  const displayLabel =
    currentOpt?.label ??
    (selectedLabel && value ? selectedLabel : value !== undefined && value !== null && value !== "" ? String(value) : "");

  return (
    <div ref={containerRef} className="relative" data-record-picker={field.name}>
      <div className="flex items-center gap-1">
        <button
          id={id}
          type="button"
          data-form-field={field.name}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={describedBy}
          className={cx("field flex items-center justify-between text-left text-sm", error && "border-bad")}
          onClick={() => setOpen((o) => !o)}
        >
          <span className={cx("truncate", !displayLabel && "text-fg-3")}>
            {displayLabel || field.placeholder || `Search ${field.label.toLowerCase()}…`}
          </span>
          <ChevronDown size={13} className="shrink-0 text-fg-3" aria-hidden />
        </button>
        {displayLabel && (
          <button
            type="button"
            className="icon-btn size-8 shrink-0"
            aria-label={`Clear ${field.label}`}
            onClick={() => {
              setSelectedLabel("");
              onChange("");
            }}
          >
            <X size={13} />
          </button>
        )}
      </div>

      {open && (
        <div className="absolute right-0 left-0 z-30 mt-1 overflow-hidden rounded-xl border border-line-2 bg-raised shadow-pop animate-pop-in">
          <div className="flex items-center gap-2 border-b border-line px-2.5 py-2">
            {loading ? <Spinner size={13} /> : <Search size={13} className="shrink-0 text-fg-3" aria-hidden />}
            <input
              type="search"
              autoFocus
              aria-label={`Search ${field.label}`}
              placeholder={`Search ${field.label.toLowerCase()}…`}
              className="w-full bg-transparent text-xs text-fg outline-none placeholder:text-fg-3"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setHighlightIdx((i) => Math.min(filtered.length - 1, i + 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setHighlightIdx((i) => Math.max(0, i - 1));
                } else if (e.key === "Enter" && filtered[highlightIdx]) {
                  e.preventDefault();
                  const opt = filtered[highlightIdx]!;
                  setSelectedLabel(opt.label);
                  onChange(opt.value);
                  setOpen(false);
                }
              }}
            />
          </div>
          <ul role="listbox" className="max-h-56 overflow-y-auto py-1">
            {filtered.length === 0 ? (
              <li className="px-3 py-2.5 text-xs text-fg-3">
                {loading ? "Searching…" : "No matching records."}
              </li>
            ) : (
              filtered.map((opt, idx) => {
                const selected = String(opt.value) === String(value ?? "");
                return (
                  <li key={String(opt.value)}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={cx(
                        "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors",
                        idx === highlightIdx ? "bg-hover text-fg" : "text-fg-2 hover:bg-hover",
                        selected && "font-medium text-fg",
                      )}
                      onMouseEnter={() => setHighlightIdx(idx)}
                      onClick={() => {
                        setSelectedLabel(opt.label);
                        onChange(opt.value);
                        setOpen(false);
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                      {selected && <Check size={12} className="shrink-0 text-ok" />}
                    </button>
                  </li>
                );
              })
            )}
          </ul>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// File & Photo Upload Control
// ---------------------------------------------------------------------------

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FileUploadControl({
  id,
  field,
  value,
  error,
  describedBy,
  onChange,
}: {
  id: string;
  field: AppFormField;
  value: UploadedFilePayload | string | undefined;
  error?: string;
  describedBy?: string;
  onChange: (value: UploadedFilePayload | "") => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [sizeError, setSizeError] = useState<string | null>(null);
  const isPhoto = field.input === "photo";
  const fileObj = value && typeof value === "object" ? value : undefined;

  const readFile = (file: File | undefined) => {
    if (!file) return;
    setSizeError(null);
    if (file.size > MAX_UPLOAD_BYTES) {
      setSizeError("This file is over 10 MB. Choose a smaller file.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      const comma = dataUrl.indexOf(",");
      const dataBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
      onChange({
        name: file.name,
        mimeType: file.type || "application/octet-stream",
        size: file.size,
        dataBase64,
        ...(isPhoto && dataUrl.startsWith("data:image/") ? { previewUrl: dataUrl } : {}),
      });
    };
    reader.readAsDataURL(file);
  };

  return (
    <div className="flex flex-col gap-1.5">
      <input
        ref={inputRef}
        id={id}
        type="file"
        accept={field.accept ?? (isPhoto ? "image/*" : undefined)}
        data-form-field={field.name}
        aria-invalid={Boolean(error || sizeError) || undefined}
        aria-describedby={describedBy}
        className="sr-only"
        onChange={(e) => readFile(e.target.files?.[0])}
      />
      {fileObj ? (
        <div className="flex items-center gap-3 rounded-lg border border-line bg-field px-3 py-2 text-xs">
          {fileObj.previewUrl ? (
            <img
              src={fileObj.previewUrl}
              alt={fileObj.name}
              className="size-10 shrink-0 rounded-md border border-line object-cover"
            />
          ) : (
            <span className="grid size-9 shrink-0 place-items-center rounded-md bg-surface text-fg-2 shadow-[inset_0_0_0_1px_var(--c-line)]">
              {isPhoto ? <ImageIcon size={15} /> : <FileUp size={15} />}
            </span>
          )}
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium text-fg">{fileObj.name}</p>
            <p className="text-2xs text-fg-3 tnum">{formatBytes(fileObj.size)}</p>
          </div>
          <button
            type="button"
            className="btn h-6 px-2 text-2xs"
            onClick={() => inputRef.current?.click()}
          >
            Replace
          </button>
          <button
            type="button"
            className="icon-btn size-6"
            aria-label={`Remove ${fileObj.name}`}
            onClick={() => onChange("")}
          >
            <X size={13} />
          </button>
        </div>
      ) : (
        <button
          type="button"
          className={cx(
            "flex items-center justify-center gap-2 rounded-lg border border-dashed bg-field px-4 py-3 text-xs font-medium text-fg-2 transition-colors hover:border-line-2 hover:text-fg",
            error || sizeError ? "border-bad" : "border-line-2",
          )}
          onClick={() => inputRef.current?.click()}
        >
          <Upload size={14} aria-hidden />
          <span>{isPhoto ? "Choose a photo" : "Choose a file"}</span>
          <span className="text-fg-3">· up to 10 MB</span>
        </button>
      )}
      {sizeError && (
        <p role="alert" className="text-xs font-medium text-bad">
          {sizeError}
        </p>
      )}
    </div>
  );
}
