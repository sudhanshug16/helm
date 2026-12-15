import { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, Switch, Text, TextInput, View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams } from "expo-router";
import type {
  AutomationRunRecord, AutomationTrigger, AutomationUiActionDef, AutomationUiBlock, AutomationUiConfirm, AutomationUiField,
  AutomationUiRenderResult, AutomationUiTone, DaemonSystemOutput,
} from "@helm/protocol";
import { MarkdownText } from "../../src/components/MarkdownText";
import {
  BackHeader, Banner, Button, Chip, EmptyState, Feedback, ModalSheet, Panel, SectionHeader, StatusDot, monoFont, useUi, type ButtonTone, type Tone,
} from "../../src/components/ui";
import { copyText } from "../../src/lib/clipboard";
import { errorText, useHelm } from "../../src/lib/helm";
import { useThemeColors } from "../../src/lib/theme";

type Detail = DaemonSystemOutput<"automations.get">;
type Payload = Record<string, unknown>;
interface Pending { label: string; action: string; payload?: Payload; tone?: AutomationUiTone; confirm?: AutomationUiConfirm }

/* ------------------------------------------------------------------------ */
/* Helpers                                                                  */
/* ------------------------------------------------------------------------ */

function triggerLabel(trigger: AutomationTrigger) {
  if (trigger.kind === "cron") return `cron ${trigger.expression}${trigger.timezone ? ` (${trigger.timezone})` : ""}`;
  if (trigger.kind === "webhook") return `webhook ${trigger.topicPattern}`;
  return "manual";
}

function runTone(status?: string | null): Tone {
  if (status === "ok") return "green";
  if (status === "budget_exceeded") return "gold";
  if (status === "cancelled" || !status) return "neutral";
  return "red";
}

function uiTone(tone?: AutomationUiTone): Tone {
  switch (tone) {
    case "accent": return "accent";
    case "ok": return "green";
    case "warn": return "gold";
    case "danger": return "red";
    default: return "neutral";
  }
}

function buttonTone(tone?: AutomationUiTone): ButtonTone {
  if (tone === "danger") return "danger";
  if (tone === "accent" || tone === "ok") return "primary";
  return "normal";
}

function formatDuration(ms: number) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function formatWhen(iso?: string | null) {
  if (!iso) return "never";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function cell(value: unknown, kind?: string): string {
  if (value === undefined || value === null || value === "") return "—";
  if (kind === "date") {
    const date = typeof value === "string" || typeof value === "number" ? new Date(value) : undefined;
    if (date && !Number.isNaN(date.getTime())) return date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  }
  if (kind === "number" && typeof value === "number") return value.toLocaleString();
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") {
    try { return JSON.stringify(value).slice(0, 300); } catch { return "—"; }
  }
  return String(value);
}

function fieldDefaults(fields: readonly AutomationUiField[], values?: Payload): Payload {
  const out: Payload = {};
  for (const field of fields) {
    const value = values?.[field.name] ?? field.defaultValue;
    out[field.name] = value ?? (field.type === "boolean" ? false : "");
  }
  return out;
}

function coerceFieldValues(fields: readonly AutomationUiField[], values: Payload): Payload {
  const out: Payload = {};
  for (const field of fields) {
    const raw = values[field.name];
    if (field.type === "boolean") { out[field.name] = Boolean(raw); continue; }
    if (raw === undefined || raw === null || raw === "") continue;
    if (field.type === "number") {
      const n = typeof raw === "number" ? raw : Number(raw);
      if (Number.isFinite(n)) out[field.name] = n;
      continue;
    }
    out[field.name] = raw;
  }
  return out;
}

function validateFields(fields: readonly AutomationUiField[], values: Payload): string | undefined {
  for (const field of fields) {
    const raw = values[field.name];
    const blank = raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "");
    if (field.required && field.type !== "boolean" && blank) return `${field.label} is required`;
    if (field.type === "number" && !blank && !Number.isFinite(Number(raw))) return `${field.label} must be a number`;
  }
  return undefined;
}

/* ------------------------------------------------------------------------ */
/* Structured UI Kit renderer                                               */
/* ------------------------------------------------------------------------ */

interface UiCtx {
  params: Payload;
  busy: boolean;
  request: (pending: Pending) => void;
  setParams: (params: Payload) => void;
}

function ActionRow({ actions, ctx, payload }: { actions?: AutomationUiActionDef[]; ctx: UiCtx; payload?: (def: AutomationUiActionDef) => Payload | undefined }) {
  const s = useUi();
  if (!actions?.length) return null;
  return (
    <View style={s.actions}>
      {actions.map((def) => (
        <Button key={def.id} size="sm" tone={buttonTone(def.tone)} label={def.label} disabled={ctx.busy}
          onPress={() => ctx.request({ label: def.label, action: def.action, tone: def.tone, confirm: def.confirm, payload: payload?.(def) ?? def.payload })} />
      ))}
    </View>
  );
}

function FieldInput({ field, value, onChange }: { field: AutomationUiField; value: unknown; onChange: (value: unknown) => void }) {
  const s = useUi();
  const c = useThemeColors();
  if (field.type === "boolean") {
    return (
      <View style={s.spread}>
        <Text style={s.label}>{field.label}</Text>
        <Switch accessibilityLabel={field.label} value={Boolean(value)} onValueChange={onChange}
          thumbColor={value ? c.green : c.muted} trackColor={{ false: c.line, true: c.greenDark }} />
      </View>
    );
  }
  if (field.type === "select") {
    return (
      <View style={{ gap: 6 }}>
        <Text style={s.label}>{field.label}{field.required ? " *" : ""}</Text>
        <View style={s.actions}>
          {(field.options ?? []).map((option) => (
            <Chip key={option.value} label={option.label} selected={value === option.value}
              onPress={() => onChange(value === option.value ? "" : option.value)} />
          ))}
        </View>
      </View>
    );
  }
  return (
    <View style={{ gap: 6 }}>
      <Text style={s.label}>{field.label}{field.required ? " *" : ""}</Text>
      <TextInput
        value={value === undefined || value === null ? "" : String(value)} onChangeText={onChange}
        placeholder={field.placeholder ?? (field.type === "date" ? "YYYY-MM-DD" : undefined)} placeholderTextColor={c.muted}
        keyboardType={field.type === "number" ? "decimal-pad" : "default"} multiline={field.type === "textarea"}
        autoCapitalize="none" autoCorrect={field.type === "textarea"} accessibilityLabel={field.label}
        style={[s.input, field.type === "textarea" && { minHeight: 90, textAlignVertical: "top" }]}
      />
    </View>
  );
}

function FiltersBlock({ block, ctx }: { block: Extract<AutomationUiBlock, { type: "filters" }>; ctx: UiCtx }) {
  const s = useUi();
  const [values, setValues] = useState<Payload>(() => fieldDefaults(block.fields, { ...block.values, ...pick(ctx.params, block.fields) }));
  const emptied = Object.fromEntries(block.fields.map((field) => [field.name, undefined]));
  const apply = (next: Payload) => ctx.setParams({ ...ctx.params, ...emptied, ...coerceFieldValues(block.fields, next), page: 0 });
  return (
    <View style={[s.panel, { padding: 14, gap: 10 }]}>
      {block.fields.map((field) => (
        <FieldInput key={field.name} field={field} value={values[field.name]} onChange={(value) => setValues((now) => ({ ...now, [field.name]: value }))} />
      ))}
      <View style={s.actions}>
        <Button size="sm" tone="primary" label={block.submitLabel ?? "Apply"} disabled={ctx.busy} onPress={() => apply(values)} />
        <Button size="sm" label="Reset" disabled={ctx.busy} onPress={() => { const next = fieldDefaults(block.fields); setValues(next); apply(next); }} />
      </View>
    </View>
  );
}

const pick = (params: Payload, fields: readonly AutomationUiField[]) =>
  Object.fromEntries(fields.filter((field) => params[field.name] !== undefined).map((field) => [field.name, params[field.name]]));

function FormBlock({ block, ctx }: { block: Extract<AutomationUiBlock, { type: "form" }>; ctx: UiCtx }) {
  const s = useUi();
  const [values, setValues] = useState<Payload>(() => fieldDefaults(block.fields));
  const [error, setError] = useState<string>();
  return (
    <View style={[s.panel, { padding: 14, gap: 10 }]}>
      {block.title ? <Text style={[s.label, { fontSize: 15 }]}>{block.title}</Text> : null}
      {block.description ? <Text style={s.muted}>{block.description}</Text> : null}
      {block.fields.map((field) => (
        <FieldInput key={field.name} field={field} value={values[field.name]} onChange={(value) => setValues((now) => ({ ...now, [field.name]: value }))} />
      ))}
      <Feedback text={error} error />
      <View style={s.actions}>
        <Button tone="primary" label={block.submitLabel ?? "Submit"} disabled={ctx.busy}
          onPress={() => {
            const invalid = validateFields(block.fields, values);
            setError(invalid);
            if (invalid) return;
            ctx.request({ label: block.submitLabel ?? "Submit", action: block.action, confirm: block.confirm, tone: "accent", payload: coerceFieldValues(block.fields, values) });
          }} />
      </View>
    </View>
  );
}

function TableBlock({ block, ctx }: { block: Extract<AutomationUiBlock, { type: "table" }>; ctx: UiCtx }) {
  const s = useUi();
  const c = useThemeColors();
  const [first, ...rest] = block.columns;
  const paging = block.pagination;
  const pages = paging ? Math.max(1, Math.ceil(paging.total / paging.pageSize)) : 1;
  const page = paging ? Math.min(Math.max(0, paging.page), pages - 1) : 0;
  return (
    <View style={{ gap: 8 }}>
      {block.title ? <Text style={[s.label, { fontSize: 15 }]}>{block.title}</Text> : null}
      {block.rows.length === 0 ? <View style={[s.panel, { padding: 14 }]}><Text style={s.muted}>{block.emptyMessage ?? "No rows."}</Text></View> : null}
      {block.rows.map((row, index) => {
        const key = String(row[block.rowIdKey] ?? index);
        const detailAction = block.detailAction;
        const body = (pressed: boolean) => (
          <View style={[s.panel, { padding: 12, gap: 6, backgroundColor: pressed ? c.panelAlt : c.panel }]}>
            {first ? (
              <View style={s.spread}>
                <Text style={[s.label, { flex: 1, fontSize: 14 }]} numberOfLines={2}>{cell(row[first.key], first.kind)}</Text>
                {detailAction ? <Text style={{ color: c.muted, fontSize: 18 }}>›</Text> : null}
              </View>
            ) : null}
            {rest.map((column) => {
              const text = cell(row[column.key], column.kind);
              return (
                <View key={column.key} style={{ flexDirection: "row", gap: 10 }}>
                  <Text style={{ color: c.muted, fontSize: 13, width: 110 }} numberOfLines={1}>{column.label}</Text>
                  {column.kind === "badge" && text !== "—"
                    ? <Chip label={text} tone="accent" selected />
                    : <Text selectable style={{ flex: 1, color: c.text, fontSize: 13, fontFamily: column.kind === "mono" ? monoFont : undefined }}>{text}</Text>}
                </View>
              );
            })}
            <ActionRow actions={block.rowActions} ctx={ctx} payload={(def) => ({ ...def.payload, rowId: row[block.rowIdKey], row })} />
          </View>
        );
        if (!detailAction) return <View key={key}>{body(false)}</View>;
        return (
          <Pressable key={key} accessibilityRole="button" disabled={ctx.busy}
            onPress={() => ctx.request({ label: "Open", action: detailAction, payload: row })}>
            {({ pressed }) => body(pressed)}
          </Pressable>
        );
      })}
      {paging && pages > 1 ? (
        <View style={[s.row, { justifyContent: "center" }]}>
          <Button size="sm" label="‹ Prev" disabled={page <= 0 || ctx.busy} onPress={() => ctx.setParams({ ...ctx.params, page: page - 1, pageSize: paging.pageSize })} />
          <Text style={s.muted}>Page {page + 1} of {pages} · {paging.total} rows</Text>
          <Button size="sm" label="Next ›" disabled={page >= pages - 1 || ctx.busy} onPress={() => ctx.setParams({ ...ctx.params, page: page + 1, pageSize: paging.pageSize })} />
        </View>
      ) : null}
    </View>
  );
}

function ChartBlock({ block }: { block: Extract<AutomationUiBlock, { type: "chart" }> }) {
  const s = useUi();
  const c = useThemeColors();
  const points = block.data.map((row) => ({ label: cell(row[block.xKey]), value: Number(row[block.yKey]) })).filter((point) => Number.isFinite(point.value)).slice(0, 60);
  const max = Math.max(1, ...points.map((point) => Math.abs(point.value)));
  if (block.chartType === "sparkline" || block.chartType === "line") {
    return (
      <View style={[s.panel, { padding: 14, gap: 8 }]}>
        {block.title ? <Text style={s.label}>{block.title}</Text> : null}
        <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 2, height: 64 }}>
          {points.map((point, index) => (
            <View key={index} style={{ flex: 1, height: Math.max(2, (Math.abs(point.value) / max) * 64), backgroundColor: c.accent, borderRadius: 2, opacity: 0.85 }} />
          ))}
        </View>
        {points.length ? (
          <View style={s.spread}>
            <Text style={s.muted}>{points[0]!.label}</Text>
            <Text style={s.label}>{points[points.length - 1]!.value.toLocaleString()}{block.valueSuffix ?? ""}</Text>
          </View>
        ) : <Text style={s.muted}>No data.</Text>}
      </View>
    );
  }
  return (
    <View style={[s.panel, { padding: 14, gap: 8 }]}>
      {block.title ? <Text style={s.label}>{block.title}</Text> : null}
      {points.length === 0 ? <Text style={s.muted}>No data.</Text> : points.map((point, index) => (
        <View key={index} style={{ gap: 3 }}>
          <View style={s.spread}>
            <Text style={[s.muted, { flex: 1 }]} numberOfLines={1}>{point.label}</Text>
            <Text style={[s.label, { fontSize: 12 }]}>{point.value.toLocaleString()}{block.valueSuffix ?? ""}</Text>
          </View>
          <View style={{ height: 8, borderRadius: 4, backgroundColor: c.panelAlt, overflow: "hidden" }}>
            <View style={{ width: `${Math.max(1, (Math.abs(point.value) / max) * 100)}%`, height: "100%", backgroundColor: c.accent, borderRadius: 4 }} />
          </View>
        </View>
      ))}
    </View>
  );
}

function UiBlock({ block, ctx }: { block: AutomationUiBlock; ctx: UiCtx }) {
  const s = useUi();
  const c = useThemeColors();
  switch (block.type) {
    case "header":
      return (
        <View style={{ gap: 6 }}>
          <Text style={s.subheading}>{block.title}</Text>
          {block.subtitle ? <Text style={s.muted}>{block.subtitle}</Text> : null}
          {block.badges?.length ? <View style={s.actions}>{block.badges.map((badge, index) => <Chip key={index} label={badge.label} tone={uiTone(badge.tone)} selected />)}</View> : null}
          <ActionRow actions={block.actions} ctx={ctx} />
        </View>
      );
    case "metrics":
      return (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          {block.items.map((item, index) => {
            const tone = uiTone(item.tone);
            const ink = tone === "green" ? c.green : tone === "gold" ? c.gold : tone === "red" ? c.red : tone === "accent" ? c.accent : c.text;
            return (
              <View key={index} style={[s.panel, { padding: 12, gap: 2, flexGrow: 1, minWidth: "45%" }]}>
                <Text style={s.muted} numberOfLines={1}>{item.label}</Text>
                <Text style={{ fontSize: 24, fontWeight: "800", color: ink, letterSpacing: -0.5 }}>{typeof item.value === "number" ? item.value.toLocaleString() : item.value}</Text>
                {item.delta ? <Text style={[s.muted, { fontSize: 12 }]}>{item.delta}</Text> : null}
              </View>
            );
          })}
        </View>
      );
    case "filters": return <FiltersBlock block={block} ctx={ctx} />;
    case "table": return <TableBlock block={block} ctx={ctx} />;
    case "detail":
      return (
        <View style={[s.panel, { padding: 14, gap: 8 }]}>
          <Text style={[s.label, { fontSize: 15 }]}>{block.title}</Text>
          {block.subtitle ? <Text style={s.muted}>{block.subtitle}</Text> : null}
          {block.fields.map((field, index) => (
            <View key={index} style={{ flexDirection: "row", gap: 10 }}>
              <Text style={{ color: c.muted, fontSize: 13, width: 110 }}>{field.label}</Text>
              <Text selectable style={{ flex: 1, color: c.text, fontSize: 13, fontFamily: field.mono ? monoFont : undefined }}>{cell(field.value)}</Text>
            </View>
          ))}
          <ActionRow actions={block.actions} ctx={ctx} />
        </View>
      );
    case "form": return <FormBlock block={block} ctx={ctx} />;
    case "chart": return <ChartBlock block={block} />;
    case "markdown": return <MarkdownText text={block.content} />;
    case "alert": return <Banner tone={uiTone(block.tone) === "neutral" ? "accent" : uiTone(block.tone)} title={block.title ?? (block.tone === "danger" ? "Error" : "Note")} body={block.message} />;
    default: return null;
  }
}

/* ------------------------------------------------------------------------ */
/* Runs                                                                     */
/* ------------------------------------------------------------------------ */

function RunCard({ run }: { run: AutomationRunRecord }) {
  const s = useUi();
  const c = useThemeColors();
  const [open, setOpen] = useState(false);
  const warnings = run.telemetry.nPlusOneWarnings;
  let output = "";
  if (run.resultJson !== undefined) {
    try { output = JSON.stringify(run.resultJson, null, 2) ?? ""; } catch { output = String(run.resultJson); }
  }
  return (
    <View style={[s.panel, { padding: 12, gap: 8 }]}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen((value) => !value)} style={{ gap: 6 }}>
        <View style={s.spread}>
          <View style={[s.row, { flexShrink: 1 }]}>
            <StatusDot tone={runTone(run.status)} />
            <Chip label={run.status.replace(/_/g, " ")} tone={runTone(run.status)} selected />
            <Text style={s.muted}>{run.triggerKind.replace(/_/g, " ")}</Text>
          </View>
          <Text style={{ color: c.muted, fontSize: 16 }}>{open ? "▾" : "▸"}</Text>
        </View>
        <View style={s.actions}>
          <Text style={s.muted}>{formatWhen(run.startedAt)}</Text>
          <Text style={s.muted}>· {formatDuration(run.durationMs)}</Text>
          <Text style={s.muted}>· {run.telemetry.mcpCalls} MCP call{run.telemetry.mcpCalls === 1 ? "" : "s"}</Text>
          {warnings.length ? <Chip label={`N+1 ×${warnings.reduce((sum, warning) => sum + warning.count, 0)}`} tone="gold" selected /> : null}
        </View>
        {run.error ? <Text style={s.error} numberOfLines={open ? undefined : 2}>{run.error}</Text> : null}
      </Pressable>
      {open ? (
        <View style={{ gap: 8 }}>
          {warnings.map((warning, index) => (
            <Text key={index} style={[s.muted, { color: c.gold }]}>⚠ {warning.tool}: {warning.message}</Text>
          ))}
          {Object.keys(run.telemetry.callsByTool).length ? (
            <View style={s.actions}>
              {Object.entries(run.telemetry.callsByTool).sort(([, a], [, b]) => b - a).map(([tool, count]) => <Chip key={tool} label={`${tool} ×${count}`} />)}
            </View>
          ) : null}
          {run.logs.length ? (
            <ScrollView horizontal style={{ backgroundColor: c.bg, borderRadius: 10, borderWidth: 1, borderColor: c.line, maxHeight: 260 }} contentContainerStyle={{ padding: 10 }}>
              <Text selectable style={{ fontFamily: monoFont, fontSize: 11, color: c.text }}>
                {run.logs.slice(-80).map((log) => `${log.ts.slice(11, 19)} ${log.level.toUpperCase().padEnd(5)} ${log.message}`).join("\n")}
              </Text>
            </ScrollView>
          ) : <Text style={s.muted}>No logs.</Text>}
          {output ? (
            <View style={{ gap: 6 }}>
              <View style={s.spread}>
                <Text style={s.label}>Output</Text>
                <Button size="sm" tone="ghost" label="Copy" onPress={() => void copyText(output)} />
              </View>
              <ScrollView horizontal style={{ backgroundColor: c.bg, borderRadius: 10, borderWidth: 1, borderColor: c.line, maxHeight: 260 }} contentContainerStyle={{ padding: 10 }}>
                <Text selectable style={{ fontFamily: monoFont, fontSize: 11, color: c.text }}>{output.slice(0, 8000)}</Text>
              </ScrollView>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/* ------------------------------------------------------------------------ */
/* Screen                                                                   */
/* ------------------------------------------------------------------------ */

export default function AutomationScreen() {
  const s = useUi();
  const c = useThemeColors();
  const { id: rawId } = useLocalSearchParams<{ id: string }>();
  const id = String(rawId ?? "");
  const { connection, pod } = useHelm();
  const online = connection.state === "online";

  const [detail, setDetail] = useState<Detail>();
  const [runs, setRuns] = useState<AutomationRunRecord[]>();
  const [error, setError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [ui, setUi] = useState<AutomationUiRenderResult>();
  const [uiError, setUiError] = useState<string>();
  const [uiBusy, setUiBusy] = useState(false);
  const [params, setParams] = useState<Payload>({});
  const [pending, setPending] = useState<Pending>();
  const [showSource, setShowSource] = useState(false);

  const manifest = detail?.source.manifest;

  const load = useCallback(async () => {
    if (pod.getSnapshot().state !== "online" || !id) return;
    try {
      const [got, recent] = await Promise.all([
        pod.callSystem("automations.get", { id }),
        pod.callSystem("automations.runs", { automationId: id, limit: 25 }),
      ]);
      setDetail(got);
      setRuns(recent.items);
      setError(undefined);
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [id, pod]);

  const render = useCallback(async (nextParams: Payload) => {
    if (pod.getSnapshot().state !== "online" || !id) return;
    setUiBusy(true);
    setUiError(undefined);
    try {
      setUi(await pod.callSystem("automations.renderUi", { id, params: nextParams }));
    } catch (cause) {
      setUiError(errorText(cause));
    } finally {
      setUiBusy(false);
    }
  }, [id, pod]);

  useEffect(() => { if (online) void load(); }, [connection.revision, load, online]);
  const isUi = manifest?.kind === "ui";
  useEffect(() => { if (online && isUi) void render(params); }, [isUi, online, params, render]);

  // Structured apps may ask to be re-rendered on an interval.
  const interval = ui?.spec?.refreshIntervalSec;
  useEffect(() => {
    if (!interval || !online) return;
    const timer = setInterval(() => void render(params), Math.max(10, interval) * 1000);
    return () => clearInterval(timer);
  }, [interval, online, params, render]);

  async function refresh() {
    setRefreshing(true);
    try {
      await Promise.all([load(), isUi ? render(params) : Promise.resolve()]);
    } finally {
      setRefreshing(false);
    }
  }

  async function toggle(enabled: boolean) {
    if (!detail) return;
    setBusy("toggle");
    try {
      const { manifest: next } = await pod.callSystem("automations.toggle", { id, enabled });
      setDetail({ ...detail, source: { ...detail.source, manifest: next }, summary: { ...detail.summary, manifest: next } });
    } catch (cause) {
      setFeedback({ text: errorText(cause), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function runNow() {
    setBusy("run");
    setFeedback(undefined);
    try {
      const { run } = await pod.callSystem("automations.run", { id });
      setFeedback({ text: `Run ${run.status.replace(/_/g, " ")} in ${formatDuration(run.durationMs)}${run.error ? ` — ${run.error}` : ""}`, error: run.status !== "ok" });
      setRuns((items) => [run, ...(items ?? []).filter((item) => item.runId !== run.runId)].slice(0, 25));
    } catch (cause) {
      setFeedback({ text: errorText(cause), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  async function runAction(next: Pending) {
    setPending(undefined);
    setUiBusy(true);
    setUiError(undefined);
    try {
      const result = await pod.callSystem("automations.runUiAction", { id, action: next.action, payload: next.payload, params });
      setUi(result);
      if (result.error) setUiError(result.error);
    } catch (cause) {
      setUiError(errorText(cause));
    } finally {
      setUiBusy(false);
    }
  }

  const ctx: UiCtx = {
    params, busy: uiBusy,
    request: (next) => { if (next.confirm) setPending(next); else void runAction(next); },
    setParams,
  };

  const spec = ui?.spec;
  const toast = spec?.toast;

  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      <BackHeader
        title={manifest?.name ?? id}
        subtitle={manifest ? `${manifest.kind === "ui" ? "UI App" : "Headless automation"} · ${manifest.scope} · v${manifest.version}` : undefined}
        right={<Button size="sm" tone="ghost" label="↻" accessibilityLabel="Refresh" loading={refreshing} onPress={() => void refresh()} />}
      />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          keyboardShouldPersistTaps="handled" contentContainerStyle={s.page}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.muted} colors={[c.accent]} />}
        >
          {!connection.url ? <EmptyState title="No pod paired" body="Pair a pod on the Device tab to run automations." />
            : !online ? <Banner tone="gold" title="Pod offline" body="Automations run on your pod. This loads when it reconnects." /> : null}
          {error ? <Banner tone="red" title="Couldn't load automation" body={error} /> : null}
          {online && !detail && !error ? <View style={s.row}><ActivityIndicator color={c.muted} /><Text style={s.muted}>Loading…</Text></View> : null}
          <Feedback {...feedback} />

          {manifest && detail ? (
            <Panel>
              {manifest.description ? <Text style={s.body}>{manifest.description}</Text> : null}
              <View style={s.spread}>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={s.label}>{manifest.enabled ? "Enabled" : "Disabled"}</Text>
                  <Text style={s.muted}>Last run {detail.summary.lastRunStatus ? `${detail.summary.lastRunStatus} · ${formatWhen(detail.summary.lastRunAt)}` : "never"}</Text>
                </View>
                <Switch accessibilityLabel="Enabled" value={manifest.enabled} disabled={busy === "toggle" || !online}
                  onValueChange={(enabled) => void toggle(enabled)}
                  thumbColor={manifest.enabled ? c.green : c.muted} trackColor={{ false: c.line, true: c.greenDark }} />
              </View>
              <View style={s.actions}>
                <Button tone="primary" label="Run now" loading={busy === "run"} disabled={!online || Boolean(busy)} onPress={() => void runNow()} />
                <Button tone="ghost" label={showSource ? "Hide code" : "View code"} onPress={() => setShowSource((value) => !value)} />
              </View>
              <View style={[s.stack, s.divider]}>
                <Text style={s.label}>Triggers</Text>
                <View style={s.actions}>{manifest.triggers.map((trigger, index) => <Chip key={index} label={triggerLabel(trigger)} tone="accent" selected />)}</View>
                {manifest.requiredMcps.length ? (
                  <>
                    <Text style={s.label}>Required MCPs</Text>
                    <View style={s.actions}>{manifest.requiredMcps.map((mcp) => <Chip key={mcp} label={mcp} />)}</View>
                  </>
                ) : null}
                <Text style={s.muted}>
                  Budget: {manifest.budget.maxMcpCalls} calls · {manifest.budget.maxCallsPerTool}/tool · {formatDuration(manifest.budget.maxDurationMs)}
                  {detail.summary.recentNPlusOneCount ? ` · ${detail.summary.recentNPlusOneCount} recent N+1 warning${detail.summary.recentNPlusOneCount === 1 ? "" : "s"}` : ""}
                </Text>
              </View>
              {showSource ? (
                <ScrollView horizontal style={{ backgroundColor: c.bg, borderRadius: 10, borderWidth: 1, borderColor: c.line, maxHeight: 360 }} contentContainerStyle={{ padding: 10 }}>
                  <Text selectable style={{ fontFamily: monoFont, fontSize: 11, color: c.text }}>{detail.source.code.slice(0, 30_000)}</Text>
                </ScrollView>
              ) : null}
            </Panel>
          ) : null}

          {isUi ? (
            <>
              <SectionHeader title="Live App UI" detail={ui ? `${ui.telemetry.mcpCalls} calls · ${formatDuration(ui.durationMs)}` : undefined}
                action={uiBusy ? <ActivityIndicator size="small" color={c.muted} /> : undefined} />
              {uiError ? <Banner tone="red" title="App error" body={uiError} action={<View style={s.actions}><Button size="sm" label="Retry" onPress={() => void render(params)} /></View>} /> : null}
              {toast ? <Banner tone={uiTone(toast.tone) === "neutral" ? "accent" : uiTone(toast.tone)} title={toast.message} /> : null}
              {ui?.mode === "sandbox" ? (
                <Panel title="Opens on Helm Desktop">
                  <Text style={s.body}>This App renders a sandboxed HTML interface, which runs on Helm Desktop. Its runs, logs and controls are available here.</Text>
                  {ui.html ? <Text style={[s.muted, { fontFamily: monoFont }]} numberOfLines={6}>{ui.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 600) || "(no text content)"}</Text> : null}
                </Panel>
              ) : spec ? (
                <View style={{ gap: 14, opacity: uiBusy ? 0.6 : 1 }}>
                  <View style={{ gap: 2 }}>
                    <Text style={s.subheading}>{spec.title}</Text>
                    {spec.subtitle ? <Text style={s.muted}>{spec.subtitle}</Text> : null}
                  </View>
                  {spec.blocks.map((block, index) => <UiBlock key={`${block.type}-${index}`} block={block} ctx={ctx} />)}
                </View>
              ) : ui && !uiError ? <Text style={s.muted}>The App returned no UI.</Text>
                : !ui && uiBusy ? <View style={s.row}><ActivityIndicator color={c.muted} /><Text style={s.muted}>Rendering…</Text></View> : null}
            </>
          ) : null}

          {runs ? (
            <>
              <SectionHeader title="Recent runs" detail={runs.length ? String(runs.length) : undefined} />
              {runs.length === 0 ? <Panel><Text style={s.muted}>No runs yet. Tap Run now to try it.</Text></Panel>
                : runs.map((run) => <RunCard key={run.runId} run={run} />)}
            </>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>

      <ModalSheet
        visible={Boolean(pending)} onClose={() => setPending(undefined)} title={pending?.confirm?.title ?? pending?.label}
        footer={pending ? (
          <View style={[s.actions, { justifyContent: "flex-end" }]}>
            <Button label="Cancel" onPress={() => setPending(undefined)} />
            <Button tone={pending.tone === "danger" ? "danger" : "primary"} label={pending.confirm?.confirmLabel ?? pending.label} onPress={() => void runAction(pending)} />
          </View>
        ) : undefined}
      >
        {pending?.confirm ? <Text style={s.body}>{pending.confirm.message}</Text> : null}
      </ModalSheet>
    </SafeAreaView>
  );
}
