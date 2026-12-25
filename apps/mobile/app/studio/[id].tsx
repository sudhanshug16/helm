import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator, Image, KeyboardAvoidingView, Linking, Platform, Pressable, RefreshControl, ScrollView, Switch, Text,
  TextInput, View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams, useRouter, type Href } from "expo-router";
import {
  cellValue, isRowSelectable, isStudioRecordWidget, readField, renderConfirmText, resolveLink, resolveStudioProps, rowIdOf,
  studioImageSource, studioMapPins, studioWidgetOptions,
  type AppDoc, type AppId, type ComponentId, type DaemonSystemOutput, type PageId, type QueryId, type StudioCustomComponent,
  type StudioDetailComponent, type StudioFiltersComponent, type StudioFormat, type StudioInputValue, type StudioLink,
  type StudioLivePageResult, type StudioPageState, type StudioQueryResult, type StudioRecordWidget, type StudioResolvedLink,
  type StudioRow, type StudioScalar, type StudioTableComponent, type StudioTone, type StudioWidgetComponent,
} from "@helm/protocol";
import { MarkdownText } from "../../src/components/MarkdownText";
import {
  BackHeader, Banner, Button, Chip, EmptyState, Feedback, ModalSheet, Panel, StatusDot, monoFont, useUi, type Tone,
} from "../../src/components/ui";
import { parseDate } from "../../src/lib/dates";
import { errorText, useHelm } from "../../src/lib/helm";
import { useThemeColors } from "../../src/lib/theme";

type StudioApp = DaemonSystemOutput<"studio.get">;
type InputValues = Record<string, StudioInputValue>;
type RowId = string | number;

interface NavEntry {
  pageId: PageId;
  params: Record<string, StudioScalar>;
  state: StudioPageState;
}

/** Everything a component renderer needs from the runner. */
interface Host {
  doc: AppDoc;
  live?: StudioLivePageResult;
  loading: boolean;
  entry: NavEntry;
  params: Record<string, string | number>;
  inputs: (cid: ComponentId) => InputValues | undefined;
  setInputs: (cid: ComponentId, values: InputValues | undefined) => void;
  setPage: (query: QueryId, page: number) => void;
  setSort: (query: QueryId, field: string) => void;
  resolve: (link: StudioLink, row?: StudioRow, value?: unknown) => StudioResolvedLink;
  follow: (link: StudioLink, row?: StudioRow, value?: unknown) => void;
  selected: (cid: ComponentId) => RowId[];
  toggleSelected: (cid: ComponentId, id: RowId) => void;
  openAction: (cid: ComponentId) => void;
  refresh: () => void;
  reset: () => void;
}

/* ------------------------------------------------------------------------ */
/* Formatting                                                               */
/* ------------------------------------------------------------------------ */

const humanize = (value: string) => value.replace(/[_-]+/g, " ").replace(/^\w/, (first) => first.toUpperCase());

function toNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

function formatNumber(n: number) {
  return Math.abs(n) >= 1000 || Number.isInteger(n) ? n.toLocaleString() : n.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function displayValue(value: unknown, format?: StudioFormat): string {
  if (value === undefined || value === null || value === "") return "—";
  if (format === "date" || format === "datetime") {
    const date = typeof value === "string" || typeof value === "number" ? parseDate(value) : undefined;
    if (date && !Number.isNaN(date.getTime())) {
      return format === "date" ? date.toLocaleDateString() : date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    }
  }
  if (format === "number") {
    const n = toNumber(value);
    if (n !== undefined) return formatNumber(n);
  }
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") return JSON.stringify(value).slice(0, 300);
  if (format === "badge") return humanize(String(value));
  return String(value);
}

function toneOf(tone: StudioTone | undefined): Tone {
  switch (tone) {
    case "accent": return "accent";
    case "success": return "green";
    case "warning": return "gold";
    case "danger": return "red";
    default: return "neutral";
  }
}

function toneColor(c: ReturnType<typeof useThemeColors>, tone: StudioTone | undefined) {
  switch (tone) {
    case "accent": return c.accent;
    case "success": return c.green;
    case "warning": return c.gold;
    case "danger": return c.red;
    default: return c.text;
  }
}

const okRows = (result: StudioQueryResult | undefined) => result?.status === "ok" ? result.rows : undefined;

/* ------------------------------------------------------------------------ */
/* Shared pieces                                                            */
/* ------------------------------------------------------------------------ */

/** Loading / skipped / unavailable / error state for one query; `null` when the rows are ready. */
function QueryNotice({ host, query, noun = "data" }: { host: Host; query: QueryId | undefined; noun?: string }) {
  const s = useUi();
  const c = useThemeColors();
  if (!query) return <Text style={s.muted}>This {noun} isn't connected to data yet.</Text>;
  const result = host.live?.results[query];
  if (!result) {
    return host.loading
      ? <View style={s.row}><ActivityIndicator size="small" color={c.muted} /><Text style={s.muted}>Loading {noun}…</Text></View>
      : <Text style={s.muted}>No {noun} loaded.</Text>;
  }
  switch (result.status) {
    case "ok": return null;
    case "skipped":
      return <Text style={s.muted}>{result.reason === "missing_id" ? "Nothing selected yet." : "Nothing to show yet."}</Text>;
    case "unavailable":
      return (
        <Banner
          tone="gold"
          title={result.reason === "needs_sign_in" ? "Sign-in needed" : result.reason === "tool_missing" ? "Tool unavailable" : "Connection missing"}
          body={result.reason === "needs_sign_in" ? `${result.message} Connect this account in Helm Desktop, then refresh.` : result.message}
        />
      );
    case "error":
      return <Banner tone="red" title={`Couldn't load ${noun}`} body={result.fields?.length ? `${result.message} (${result.fields.join(", ")})` : result.message} />;
  }
}

function LinkButton({ host, link, label, row, value, tone = "normal", size = "md" }: {
  host: Host; link: StudioLink; label: string; row?: StudioRow; value?: unknown; tone?: "normal" | "primary" | "accent" | "danger"; size?: "sm" | "md";
}) {
  const s = useUi();
  const resolved = host.resolve(link, row, value);
  if (resolved.kind === "disabled") {
    return <View style={s.row}><Button size={size} label={label} disabled onPress={() => undefined} /><Text style={s.muted}>{resolved.reason}</Text></View>;
  }
  if (resolved.kind === "site") {
    return <View style={s.row}><Button size={size} label={label} disabled onPress={() => undefined} /><Text style={s.muted}>Web App · open on Helm Desktop</Text></View>;
  }
  return <Button size={size} tone={tone} label={resolved.kind === "url" ? `${label} ↗` : `${label} →`} onPress={() => host.follow(link, row, value)} />;
}

/** A formatted value; badges render as chips, links as tappable text. */
function Value({ host, value, format, link, row }: { host: Host; value: unknown; format?: StudioFormat; link?: StudioLink; row?: StudioRow }) {
  const c = useThemeColors();
  const text = displayValue(value, format);
  if (link && text !== "—") {
    const resolved = host.resolve(link, row, value);
    if (resolved.kind === "page" || resolved.kind === "url") {
      return (
        <Pressable accessibilityRole="link" hitSlop={6} onPress={() => host.follow(link, row, value)}>
          <Text style={{ color: c.accent, fontSize: 14, fontWeight: "600", textDecorationLine: "underline" }}>{text}</Text>
        </Pressable>
      );
    }
  }
  if (format === "badge" && text !== "—") return <Chip label={text} tone="accent" selected />;
  return (
    <Text selectable style={{ color: text === "—" ? c.muted : c.text, fontSize: 14, fontFamily: format === "mono" ? monoFont : undefined }}>{text}</Text>
  );
}

function KeyValue({ label, children }: { label: string; children: ReactNode }) {
  const c = useThemeColors();
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
      <Text style={{ color: c.muted, fontSize: 13, width: 110 }} numberOfLines={2}>{label}</Text>
      <View style={{ flex: 1, alignItems: "flex-start" }}>{children}</View>
    </View>
  );
}

/* ------------------------------------------------------------------------ */
/* Filters                                                                  */
/* ------------------------------------------------------------------------ */

function FiltersView({ host, cid, component }: { host: Host; cid: ComponentId; component: StudioFiltersComponent }) {
  const s = useUi();
  const c = useThemeColors();
  const current = host.inputs(cid);
  const [draft, setDraft] = useState<Record<string, string>>({});
  useEffect(() => {
    setDraft(Object.fromEntries(Object.entries(current ?? {}).map(([key, value]) => [key, value === null || value === undefined ? "" : String(value)])));
  }, [current]);

  function apply() {
    const values: InputValues = {};
    for (const field of component.fields) {
      const raw = draft[field.key]?.trim();
      if (!raw) continue;
      if (field.input === "number") {
        const n = Number(raw);
        if (Number.isFinite(n)) values[field.key] = n;
      } else if (field.input === "select") {
        const option = field.options?.find((entry) => String(entry.value) === raw);
        values[field.key] = option ? option.value : raw;
      } else {
        values[field.key] = raw;
      }
    }
    host.setInputs(cid, Object.keys(values).length ? values : undefined);
  }

  if (component.fields.length === 0) return null;
  return (
    <View style={[s.panel, { gap: 10, padding: 14 }]}>
      {component.fields.map((field) => (
        <View key={field.key} style={{ gap: 6 }}>
          <Text style={s.label}>{field.label}</Text>
          {field.input === "select" ? (
            <View style={s.actions}>
              {(field.options ?? []).map((option) => {
                const selected = draft[field.key] === String(option.value);
                return (
                  <Chip key={String(option.value)} label={option.label} selected={selected}
                    onPress={() => setDraft((values) => ({ ...values, [field.key]: selected ? "" : String(option.value) }))} />
                );
              })}
            </View>
          ) : (
            <TextInput
              value={draft[field.key] ?? ""} onChangeText={(text) => setDraft((values) => ({ ...values, [field.key]: text }))}
              placeholder={field.input === "date" ? "YYYY-MM-DD" : field.label} placeholderTextColor={c.muted}
              keyboardType={field.input === "number" ? "decimal-pad" : "default"} autoCapitalize="none" autoCorrect={false}
              returnKeyType="search" onSubmitEditing={apply} style={s.input} accessibilityLabel={field.label}
            />
          )}
        </View>
      ))}
      <View style={s.actions}>
        <Button size="sm" tone="primary" label="Apply" onPress={apply} />
        <Button size="sm" label="Clear" disabled={!current} onPress={() => { setDraft({}); host.setInputs(cid, undefined); }} />
      </View>
    </View>
  );
}

/* ------------------------------------------------------------------------ */
/* Detail                                                                   */
/* ------------------------------------------------------------------------ */

function DetailView({ host, component }: { host: Host; component: StudioDetailComponent }) {
  const s = useUi();
  const row = component.query ? okRows(host.live?.results[component.query])?.[0] : undefined;
  if (!row) {
    const ready = component.query && host.live?.results[component.query]?.status === "ok";
    return (
      <View style={[s.panel, { padding: 14 }]}>
        {ready ? <Text style={s.muted}>Record not found.</Text> : <QueryNotice host={host} query={component.query} noun="record" />}
      </View>
    );
  }
  const title = component.titleField ? readField(row, component.titleField) : undefined;
  return (
    <View style={[s.panel, { padding: 14, gap: 10 }]}>
      {title !== undefined && title !== null && title !== "" ? <Text style={s.subheading}>{displayValue(title)}</Text> : null}
      {component.fields.map((field, index) => (
        <KeyValue key={`${field.field}-${index}`} label={field.label}>
          <Value host={host} value={readField(row, field.field)} format={field.format} link={field.link} row={row} />
        </KeyValue>
      ))}
    </View>
  );
}

/* ------------------------------------------------------------------------ */
/* Table                                                                    */
/* ------------------------------------------------------------------------ */

function TableView({ host, cid, component }: { host: Host; cid: ComponentId; component: StudioTableComponent }) {
  const s = useUi();
  const c = useThemeColors();
  const query = component.query;
  const result = query ? host.live?.results[query] : undefined;
  const rows = okRows(result);
  const listQuery = query ? host.doc.queries[query] : undefined;
  const sort = query ? host.entry.state.sorts?.[query] ?? (listQuery?.kind === "list" ? listQuery.sort : undefined) : undefined;
  const sortable = component.columns.filter((column) => column.sortable && !column.from);
  const selected = host.selected(cid);
  const availability = host.live?.actions[cid];
  const action = component.batchAction;
  const page = result?.status === "ok" ? result.page ?? 1 : 1;
  const results = host.live?.results ?? {};

  return (
    <View style={{ gap: 10 }}>
      {component.title ? <Text style={[s.label, { fontSize: 15 }]}>{component.title}</Text> : null}
      {sortable.length > 0 && query ? (
        <View style={[s.actions, { gap: 6 }]}>
          <Text style={s.muted}>Sort</Text>
          {sortable.map((column) => {
            const active = sort?.field === column.field;
            return (
              <Chip key={column.field} selected={active} label={`${column.label}${active ? (sort?.dir === "asc" ? " ↑" : " ↓") : ""}`}
                onPress={() => host.setSort(query, column.field)} />
            );
          })}
        </View>
      ) : null}
      {action ? (
        <View style={[s.spread, { flexWrap: "wrap" }]}>
          <Text style={s.muted}>{selected.length ? `${selected.length} selected` : "Select rows to act on them"}</Text>
          {availability?.available ? (
            <Button
              size="sm" tone={action.tone === "danger" ? "danger" : "primary"}
              label={selected.length ? `${action.label} (${selected.length})` : action.label}
              disabled={selected.length === 0 || selected.length > availability.maxSelected}
              onPress={() => host.openAction(cid)}
            />
          ) : availability ? <Text style={s.muted}>{action.label}: {availability.message}</Text> : null}
        </View>
      ) : null}

      {!rows ? <View style={[s.panel, { padding: 14 }]}><QueryNotice host={host} query={query} noun="rows" /></View>
        : rows.length === 0 ? <View style={[s.panel, { padding: 14 }]}><Text style={s.muted}>{component.emptyText ?? "No rows to show."}</Text></View>
          : rows.map((row, index) => {
            const id = rowIdOf(component, row);
            const selectable = isRowSelectable(component, row);
            const isSelected = id !== undefined && selected.some((value) => String(value) === String(id));
            const [first, ...rest] = component.columns;
            const card = (pressed: boolean) => (
              <View style={[s.panel, { padding: 12, gap: 8, backgroundColor: pressed ? c.panelAlt : c.panel, borderColor: isSelected ? c.accent : c.line }]}>
                <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
                  {component.selection ? (
                    <Pressable
                      accessibilityRole="checkbox" accessibilityState={{ checked: isSelected, disabled: !selectable }} hitSlop={8}
                      disabled={!selectable || id === undefined} onPress={() => id !== undefined && host.toggleSelected(cid, id)}
                      style={{ width: 22, height: 22, borderRadius: 6, borderWidth: 2, marginTop: 1, alignItems: "center", justifyContent: "center",
                        borderColor: isSelected ? c.accent : c.line, backgroundColor: isSelected ? c.accent : "transparent", opacity: selectable ? 1 : 0.35 }}
                    >
                      {isSelected ? <Text style={{ color: "#ffffff", fontSize: 13, fontWeight: "900" }}>✓</Text> : null}
                    </Pressable>
                  ) : null}
                  <View style={{ flex: 1, gap: 6 }}>
                    {first ? (
                      <View style={{ alignItems: "flex-start" }}>
                        <Value host={host} value={cellValue(host.doc, first, row, results)} format={first.format} link={first.link} row={row} />
                      </View>
                    ) : null}
                    {rest.map((column, columnIndex) => (
                      <KeyValue key={`${column.field}-${columnIndex}`} label={column.label}>
                        <Value host={host} value={cellValue(host.doc, column, row, results)} format={column.format} link={column.link} row={row} />
                      </KeyValue>
                    ))}
                  </View>
                  {component.rowLink ? <Text style={{ color: c.muted, fontSize: 20 }}>›</Text> : null}
                </View>
                {component.rowButtons?.length ? (
                  <View style={s.actions}>
                    {component.rowButtons.map((button, buttonIndex) => (
                      <LinkButton key={buttonIndex} host={host} link={button.link} label={button.label} row={row} size="sm" />
                    ))}
                  </View>
                ) : null}
              </View>
            );
            const key = id !== undefined ? String(id) : String(index);
            if (!component.rowLink) return <View key={key}>{card(false)}</View>;
            const rowLink = component.rowLink;
            return (
              <Pressable key={key} accessibilityRole="button" onPress={() => host.follow(rowLink, row)}>
                {({ pressed }) => card(pressed)}
              </Pressable>
            );
          })}

      {query && result?.status === "ok" && (page > 1 || result.hasMore) ? (
        <View style={[s.row, { justifyContent: "center" }]}>
          <Button size="sm" label="‹ Prev" disabled={page <= 1 || host.loading} onPress={() => host.setPage(query, page - 1)} />
          <Text style={s.muted}>Page {page}</Text>
          <Button size="sm" label="Next ›" disabled={!result.hasMore || host.loading} onPress={() => host.setPage(query, page + 1)} />
        </View>
      ) : null}
    </View>
  );
}

/* ------------------------------------------------------------------------ */
/* Widgets                                                                  */
/* ------------------------------------------------------------------------ */

/** Text-like input that publishes on submit / blur so typing doesn't reload the page per keystroke. */
function DraftInput({ value, placeholder, onCommit, keyboardType = "default", multiline = false, label }: {
  value: string; placeholder?: string; onCommit: (text: string) => void; keyboardType?: "default" | "decimal-pad" | "email-address";
  multiline?: boolean; label: string;
}) {
  const s = useUi();
  const c = useThemeColors();
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = () => { if (text !== value) onCommit(text); };
  return (
    <TextInput
      value={text} onChangeText={setText} onSubmitEditing={commit} onBlur={commit} placeholder={placeholder} placeholderTextColor={c.muted}
      keyboardType={keyboardType} multiline={multiline} autoCapitalize="none" autoCorrect={false} returnKeyType={multiline ? "default" : "search"}
      accessibilityLabel={label} style={[s.input, multiline && { minHeight: 80, textAlignVertical: "top" }]}
    />
  );
}

function WidgetLabel({ children }: { children: string }) {
  const s = useUi();
  return <Text style={s.label}>{children}</Text>;
}

function rowLabel(row: StudioRow, field: string | undefined, fallback: string) {
  const value = field ? readField(row, field) : undefined;
  return value === undefined || value === null || value === "" ? fallback : displayValue(value);
}

const present = (value: unknown) => value !== undefined && value !== null && value !== "";

function RecordView({ host, c: widget }: { host: Host; c: StudioRecordWidget }) {
  const s = useUi();
  const c = useThemeColors();
  const [pick, setPick] = useState(0);
  const [open, setOpen] = useState<number>();
  const rows = widget.query ? okRows(host.live?.results[widget.query]) : undefined;
  if (!rows) return <QueryNotice host={host} query={widget.query} noun={widget.label.toLowerCase()} />;
  if (rows.length === 0) return <Text style={s.muted}>Nothing to show.</Text>;
  const link = widget.link;
  const follow = (row: StudioRow) => link ? () => host.follow(link, row) : undefined;
  const fields = (row: StudioRow) => Object.entries(row).filter(([, value]) => value === null || typeof value !== "object").slice(0, 12);

  switch (widget.kind) {
    case "calendar":
    case "timeline": {
      const dated = rows.map((row) => {
        const raw = widget.valueField ? readField(row, widget.valueField) : undefined;
        const time = typeof raw === "string" || typeof raw === "number" ? parseDate(raw).getTime() : Number.NaN;
        return { row, time };
      }).sort((a, b) => widget.kind === "timeline" ? (b.time || 0) - (a.time || 0) : (a.time || 0) - (b.time || 0));
      let lastDay = "";
      return (
        <View style={{ gap: 6 }}>
          {dated.map(({ row, time }, index) => {
            const valid = Number.isFinite(time);
            const day = valid ? new Date(time).toDateString() : "No date";
            const header = widget.kind === "calendar" && day !== lastDay ? day : undefined;
            lastDay = day;
            const category = widget.categoryField ? readField(row, widget.categoryField) : undefined;
            const onPress = follow(row);
            const when = valid
              ? widget.kind === "calendar" ? new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : new Date(time).toLocaleString()
              : "—";
            return (
              <View key={index} style={{ gap: 4 }}>
                {header ? <Text style={[s.label, { color: c.accent, marginTop: index ? 6 : 0 }]}>{header}</Text> : null}
                <Pressable disabled={!onPress} onPress={onPress} style={{ flexDirection: "row", gap: 10, alignItems: "flex-start" }}>
                  <View style={{ paddingTop: 6 }}><StatusDot tone={widget.kind === "timeline" ? "violet" : "accent"} /></View>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={[s.body, onPress ? { color: c.accent } : null]}>{rowLabel(row, widget.labelField, `Entry ${index + 1}`)}</Text>
                    <Text style={s.muted}>{when}{present(category) ? ` · ${displayValue(category)}` : ""}</Text>
                  </View>
                </Pressable>
              </View>
            );
          })}
        </View>
      );
    }
    case "recordTabs": {
      const current = rows[Math.min(pick, rows.length - 1)]!;
      const headline = widget.valueField ? readField(current, widget.valueField) : undefined;
      return (
        <View style={{ gap: 10 }}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
            {rows.map((row, index) => <Chip key={index} label={rowLabel(row, widget.labelField, `Tab ${index + 1}`)} selected={index === pick} onPress={() => setPick(index)} />)}
          </ScrollView>
          {present(headline) ? <Text style={s.subheading}>{displayValue(headline)}</Text> : null}
          {widget.categoryField ? <View style={{ alignItems: "flex-start" }}><Value host={host} value={readField(current, widget.categoryField)} format="badge" /></View> : null}
          {fields(current).map(([key, value]) => <KeyValue key={key} label={humanize(key)}><Value host={host} value={value} /></KeyValue>)}
          {link ? <View style={{ alignItems: "flex-start" }}><LinkButton host={host} link={link} label="Open" row={current} size="sm" /></View> : null}
        </View>
      );
    }
    case "accordion":
      return (
        <View style={{ gap: 6 }}>
          {rows.map((row, index) => {
            const expanded = open === index;
            const summary = widget.valueField ? readField(row, widget.valueField) : undefined;
            const badge = widget.categoryField ? readField(row, widget.categoryField) : undefined;
            return (
              <View key={index} style={[s.panelClear, { padding: 12, gap: 8 }]}>
                <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setOpen(expanded ? undefined : index)} style={s.spread}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={s.label}>{rowLabel(row, widget.labelField, `Item ${index + 1}`)}</Text>
                    {present(summary) ? <Text style={s.muted} numberOfLines={expanded ? undefined : 1}>{displayValue(summary)}</Text> : null}
                  </View>
                  {present(badge) ? <Chip label={displayValue(badge, "badge")} tone="accent" selected /> : null}
                  <Text style={{ color: c.muted, fontSize: 16 }}>{expanded ? "▾" : "▸"}</Text>
                </Pressable>
                {expanded ? (
                  <View style={{ gap: 6 }}>
                    {fields(row).map(([key, value]) => <KeyValue key={key} label={humanize(key)}><Value host={host} value={value} /></KeyValue>)}
                    {link ? <View style={{ alignItems: "flex-start" }}><LinkButton host={host} link={link} label="Open" row={row} size="sm" /></View> : null}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      );
    case "tagList": {
      const tags = new Map<string, { count: number; row: StudioRow }>();
      for (const row of rows) {
        const label = rowLabel(row, widget.labelField, "");
        if (!label) continue;
        const count = toNumber(widget.valueField ? readField(row, widget.valueField) : undefined);
        const prior = tags.get(label);
        tags.set(label, { count: (prior?.count ?? 0) + (count ?? (widget.valueField ? 0 : 1)), row: prior?.row ?? row });
      }
      return (
        <View style={s.actions}>
          {[...tags.entries()].map(([label, { count, row }]) => (
            <Chip key={label} label={count ? `${label} · ${formatNumber(count)}` : label} tone="accent" selected onPress={follow(row)} />
          ))}
        </View>
      );
    }
    case "jsonExplorer":
    case "codeViewer": {
      const current = rows[Math.min(pick, rows.length - 1)]!;
      const raw = widget.valueField ? readField(current, widget.valueField) : undefined;
      let text: string;
      if (widget.kind === "jsonExplorer") {
        let value = raw;
        if (typeof raw === "string") { try { value = JSON.parse(raw); } catch { value = raw; } }
        text = JSON.stringify(value, null, 2) ?? "null";
      } else {
        text = raw === undefined || raw === null ? "" : typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
      }
      const language = widget.kind === "codeViewer" && widget.categoryField ? readField(current, widget.categoryField) : undefined;
      return (
        <View style={{ gap: 8 }}>
          {rows.length > 1 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
              {rows.map((row, index) => <Chip key={index} label={rowLabel(row, widget.labelField, `Record ${index + 1}`)} selected={index === pick} onPress={() => setPick(index)} />)}
            </ScrollView>
          ) : null}
          {present(language) ? <View style={{ alignItems: "flex-start" }}><Chip label={displayValue(language)} /></View> : null}
          <ScrollView horizontal style={{ backgroundColor: c.bg, borderRadius: 10, borderWidth: 1, borderColor: c.line }} contentContainerStyle={{ padding: 10 }}>
            <Text selectable style={{ fontFamily: monoFont, fontSize: 12, color: c.text }}>{text.slice(0, 20_000) || "(empty)"}</Text>
          </ScrollView>
        </View>
      );
    }
  }
}

function WidgetView({ host, cid, c: widget }: { host: Host; cid: ComponentId; c: StudioWidgetComponent }) {
  const s = useUi();
  const c = useThemeColors();
  if (isStudioRecordWidget(widget)) {
    return <View style={{ gap: 8 }}><WidgetLabel>{widget.label}</WidgetLabel><RecordView host={host} c={widget} /></View>;
  }
  const values = host.inputs(cid);
  const value = values?.value;
  const set = (next: StudioInputValue | undefined) =>
    host.setInputs(cid, next === undefined || next === "" || (Array.isArray(next) && next.length === 0) ? undefined : { value: next });
  const query = "query" in widget ? widget.query : undefined;
  const rows = query ? okRows(host.live?.results[query]) : undefined;
  const first = rows?.[0];
  const valueField = "valueField" in widget ? widget.valueField : undefined;
  const bound = valueField && first ? readField(first, valueField) : undefined;
  const notice = query && !rows ? <QueryNotice host={host} query={query} noun={widget.label.toLowerCase()} /> : null;
  const link = "link" in widget ? widget.link : undefined;

  switch (widget.kind) {
    case "switch":
    case "checkbox":
      return (
        <View style={s.spread}>
          <WidgetLabel>{widget.label}</WidgetLabel>
          <Switch accessibilityLabel={widget.label} value={value === true} onValueChange={(on) => set(on ? true : undefined)}
            thumbColor={value === true ? c.green : c.muted} trackColor={{ false: c.line, true: c.greenDark }} />
        </View>
      );
    case "textInput":
    case "search":
    case "textarea":
    case "email":
    case "color":
    case "date":
    case "time":
    case "dateTime": {
      const placeholder = widget.placeholder ? widget.placeholder
        : widget.kind === "date" ? "YYYY-MM-DD" : widget.kind === "time" ? "HH:MM" : widget.kind === "dateTime" ? "YYYY-MM-DDTHH:MM" : widget.kind === "color" ? "#336699" : widget.label;
      return (
        <View style={{ gap: 6 }}>
          <WidgetLabel>{widget.label}</WidgetLabel>
          <DraftInput label={widget.label} value={typeof value === "string" ? value : ""} placeholder={placeholder} multiline={widget.kind === "textarea"}
            keyboardType={widget.kind === "email" ? "email-address" : "default"} onCommit={(text) => set(text.trim() || undefined)} />
        </View>
      );
    }
    case "dateRange": {
      const commit = (key: "start" | "end", text: string) => {
        const next: InputValues = { ...(values ?? {}) };
        if (text.trim()) next[key] = text.trim(); else delete next[key];
        host.setInputs(cid, Object.keys(next).length ? next : undefined);
      };
      return (
        <View style={{ gap: 6 }}>
          <WidgetLabel>{widget.label}</WidgetLabel>
          <View style={s.row}>
            <View style={{ flex: 1 }}><DraftInput label={`${widget.label} from`} value={typeof values?.start === "string" ? values.start : ""} placeholder="From YYYY-MM-DD" onCommit={(text) => commit("start", text)} /></View>
            <Text style={s.muted}>to</Text>
            <View style={{ flex: 1 }}><DraftInput label={`${widget.label} to`} value={typeof values?.end === "string" ? values.end : ""} placeholder="To YYYY-MM-DD" onCommit={(text) => commit("end", text)} /></View>
          </View>
        </View>
      );
    }
    case "number":
    case "slider": {
      const range = [widget.min !== undefined ? `min ${widget.min}` : "", widget.max !== undefined ? `max ${widget.max}` : ""].filter(Boolean).join(" · ");
      return (
        <View style={{ gap: 6 }}>
          <View style={s.spread}><WidgetLabel>{widget.label}</WidgetLabel>{range ? <Text style={s.muted}>{range}</Text> : null}</View>
          <DraftInput label={widget.label} value={typeof value === "number" ? String(value) : ""} placeholder="Any" keyboardType="decimal-pad"
            onCommit={(text) => {
              let n = toNumber(text);
              if (n !== undefined && widget.min !== undefined) n = Math.max(widget.min, n);
              if (n !== undefined && widget.max !== undefined) n = Math.min(widget.max, n);
              set(n);
            }} />
        </View>
      );
    }
    case "rating": {
      const max = Math.max(1, Math.min(10, Math.round(widget.max ?? 5)));
      const current = typeof value === "number" ? value : 0;
      return (
        <View style={{ gap: 6 }}>
          <WidgetLabel>{widget.label}</WidgetLabel>
          <View style={s.row}>
            {Array.from({ length: max }, (_, index) => index + 1).map((n) => (
              <Pressable key={n} accessibilityRole="button" accessibilityLabel={`${n} of ${max}`} hitSlop={4} onPress={() => set(n === current ? undefined : n)}>
                <Text style={{ fontSize: 26, color: n <= current ? c.gold : c.line }}>★</Text>
              </Pressable>
            ))}
            <Text style={s.muted}>{current ? `${current} of ${max}` : "Any rating"}</Text>
          </View>
        </View>
      );
    }
    case "select":
    case "radio":
    case "segmented":
    case "multiselect": {
      if (notice) return <View style={{ gap: 6 }}><WidgetLabel>{widget.label}</WidgetLabel>{notice}</View>;
      const options = studioWidgetOptions(widget, rows ?? []);
      const multi = widget.kind === "multiselect";
      const list = Array.isArray(value) ? value : [];
      return (
        <View style={{ gap: 6 }}>
          <WidgetLabel>{widget.label}</WidgetLabel>
          {options.length === 0 ? <Text style={s.muted}>No choices.</Text> : (
            <View style={s.actions}>
              {options.map((option) => {
                const selected = multi
                  ? list.some((entry) => String(entry) === String(option.value))
                  : value !== undefined && value !== null && !Array.isArray(value) && String(value) === String(option.value);
                return (
                  <Chip key={String(option.value)} label={option.label} selected={selected}
                    onPress={() => multi
                      ? set(selected ? list.filter((entry) => String(entry) !== String(option.value)) : [...list, option.value])
                      : set(selected ? undefined : option.value)} />
                );
              })}
            </View>
          )}
        </View>
      );
    }
    case "heading":
    case "markdown":
    case "badge":
    case "alert": {
      if (notice) return notice;
      const text = bound === undefined ? widget.text : widget.kind === "badge" ? humanize(displayValue(bound)) : displayValue(bound);
      if (widget.kind === "heading") return <Text style={[s.subheading, { color: toneColor(c, widget.tone) }]}>{text}</Text>;
      if (widget.kind === "markdown") return text.trim() ? <MarkdownText text={text} /> : null;
      if (widget.kind === "badge") return <View style={{ alignItems: "flex-start" }}><Chip label={text || "—"} tone={toneOf(widget.tone)} selected /></View>;
      return <Banner tone={toneOf(widget.tone ?? "accent")} title={widget.label} body={text} />;
    }
    case "image": {
      if (notice) return notice;
      const src = studioImageSource(bound) ?? studioImageSource(widget.src);
      if (!src) return <Text style={s.muted}>{widget.label}: no image.</Text>;
      return <Image accessibilityLabel={widget.label} source={{ uri: src }} resizeMode="cover" style={{ width: "100%", height: widget.height ?? 180, borderRadius: 12, backgroundColor: c.panelAlt }} />;
    }
    case "divider":
      return <View style={{ paddingVertical: Math.round((widget.height ?? 8) / 2) }}><View style={{ height: 1, backgroundColor: c.line }} /></View>;
    case "spacer":
      return <View style={{ height: widget.height ?? 24 }} />;
    case "button": {
      const tone = widget.tone === "danger" ? "danger" : widget.tone === "accent" ? "primary" : "normal";
      if (widget.action === "refresh") return <View style={{ alignItems: "flex-start" }}><Button tone={tone} label={`↻ ${widget.label}`} loading={host.loading} onPress={host.refresh} /></View>;
      if (widget.action === "reset") {
        const active = Object.keys(host.entry.state.inputs ?? {}).length > 0;
        return <View style={{ alignItems: "flex-start" }}><Button tone={tone} label={widget.label} disabled={!active} onPress={host.reset} /></View>;
      }
      return widget.link ? <View style={{ alignItems: "flex-start" }}><LinkButton host={host} link={widget.link} label={widget.label} tone={tone} /></View>
        : <View style={{ alignItems: "flex-start" }}><Button label={widget.label} disabled onPress={() => undefined} /></View>;
    }
    case "progress":
    case "stat": {
      if (notice) return notice;
      const raw = bound !== undefined ? bound : widget.value;
      const n = toNumber(raw);
      const ink = toneColor(c, widget.tone);
      if (widget.kind === "stat") {
        return (
          <View style={[s.panel, { padding: 14, gap: 4 }]}>
            <View style={s.row}>{widget.tone && widget.tone !== "neutral" ? <StatusDot tone={toneOf(widget.tone)} /> : null}<Text style={s.muted}>{widget.label}</Text></View>
            <Text style={{ fontSize: 30, fontWeight: "800", letterSpacing: -0.8, color: ink }}>
              {n === undefined ? displayValue(raw) : formatNumber(n)}{widget.unit ? <Text style={{ fontSize: 15, color: c.muted }}> {widget.unit}</Text> : null}
            </Text>
          </View>
        );
      }
      const max = widget.max ?? 100;
      const percent = n === undefined ? 0 : Math.max(0, Math.min(100, (n / max) * 100));
      return (
        <View style={{ gap: 6 }}>
          <View style={s.spread}>
            <Text style={s.label}>{widget.label}</Text>
            <Text style={s.muted}>{n === undefined ? "—" : formatNumber(n)} / {formatNumber(max)}{widget.unit ? ` ${widget.unit}` : ""}</Text>
          </View>
          <View accessibilityRole="progressbar" style={{ height: 8, borderRadius: 4, backgroundColor: c.panelAlt, overflow: "hidden" }}>
            <View style={{ width: `${percent}%`, height: "100%", borderRadius: 4, backgroundColor: toneColor(c, widget.tone ?? "accent") }} />
          </View>
        </View>
      );
    }
    case "list":
    case "cards":
    case "kanban": {
      if (notice) return <View style={{ gap: 6 }}><WidgetLabel>{widget.label}</WidgetLabel>{notice}</View>;
      const items = (rows ?? []).map((row, index) => ({
        row, index,
        label: rowLabel(row, widget.labelField, `Item ${index + 1}`),
        value: widget.valueField ? readField(row, widget.valueField) : undefined,
        category: widget.categoryField ? readField(row, widget.categoryField) : undefined,
      }));
      const item = (entry: (typeof items)[number], compact = false) => {
        const onPress = link ? () => host.follow(link, entry.row) : undefined;
        return (
          <Pressable key={entry.index} disabled={!onPress} onPress={onPress}
            style={({ pressed }) => [compact ? s.panelClear : s.panel, { padding: 12, gap: 4, opacity: pressed ? 0.75 : 1 }]}>
            <View style={s.spread}>
              <Text style={[s.label, { flex: 1 }]} numberOfLines={2}>{entry.label}</Text>
              {onPress ? <Text style={{ color: c.muted }}>›</Text> : null}
            </View>
            {present(entry.value) ? <Text style={s.muted} numberOfLines={3}>{displayValue(entry.value)}</Text> : null}
            {widget.kind !== "kanban" && present(entry.category) ? (
              <View style={{ alignItems: "flex-start" }}><Chip label={displayValue(entry.category, "badge")} /></View>
            ) : null}
          </Pressable>
        );
      };
      if (items.length === 0) return <View style={{ gap: 6 }}><WidgetLabel>{widget.label}</WidgetLabel><Text style={s.muted}>Nothing to show.</Text></View>;
      if (widget.kind === "kanban") {
        const lanes = new Map<string, typeof items>();
        for (const entry of items) {
          const lane = present(entry.category) ? displayValue(entry.category, "badge") : "Other";
          lanes.set(lane, [...(lanes.get(lane) ?? []), entry]);
        }
        return (
          <View style={{ gap: 6 }}>
            <WidgetLabel>{widget.label}</WidgetLabel>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10 }}>
              {[...lanes.entries()].map(([lane, entries]) => (
                <View key={lane} style={{ width: 230, gap: 8, backgroundColor: c.panelAlt, borderRadius: 14, padding: 10 }}>
                  <Text style={s.label}>{lane} <Text style={s.muted}>{entries.length}</Text></Text>
                  {entries.map((entry) => item(entry))}
                </View>
              ))}
            </ScrollView>
          </View>
        );
      }
      return <View style={{ gap: 8 }}><WidgetLabel>{widget.label}</WidgetLabel>{items.map((entry) => item(entry, widget.kind === "list"))}</View>;
    }
    case "barChart":
    case "lineChart":
    case "areaChart":
    case "pieChart":
    case "donutChart": {
      if (notice) return <View style={{ gap: 6 }}><WidgetLabel>{widget.label}</WidgetLabel>{notice}</View>;
      const points = (rows ?? []).map((row, index) => ({
        label: rowLabel(row, widget.labelField, `#${index + 1}`),
        value: toNumber(widget.valueField ? readField(row, widget.valueField) : undefined) ?? 0,
      })).slice(0, 50);
      const share = widget.kind === "pieChart" || widget.kind === "donutChart";
      const total = points.reduce((sum, point) => sum + Math.max(0, point.value), 0);
      const max = Math.max(1, ...points.map((point) => Math.abs(point.value)));
      const ink = toneColor(c, widget.tone ?? "accent");
      return (
        <View style={[s.panel, { padding: 14, gap: 8 }]}>
          <WidgetLabel>{widget.label}</WidgetLabel>
          {points.length === 0 ? <Text style={s.muted}>No data.</Text> : points.map((point, index) => {
            const ratio = share ? (total ? Math.max(0, point.value) / total : 0) : Math.abs(point.value) / max;
            return (
              <View key={index} style={{ gap: 3 }}>
                <View style={s.spread}>
                  <Text style={[s.muted, { flex: 1 }]} numberOfLines={1}>{point.label}</Text>
                  <Text style={[s.label, { fontSize: 12 }]}>{formatNumber(point.value)}{share ? ` · ${Math.round(ratio * 100)}%` : ""}</Text>
                </View>
                <View style={{ height: 8, borderRadius: 4, backgroundColor: c.panelAlt, overflow: "hidden" }}>
                  <View style={{ width: `${Math.max(1, ratio * 100)}%`, height: "100%", borderRadius: 4, backgroundColor: ink }} />
                </View>
              </View>
            );
          })}
        </View>
      );
    }
    case "map": {
      if (notice) return <View style={{ gap: 6 }}><WidgetLabel>{widget.label}</WidgetLabel>{notice}</View>;
      const pins = studioMapPins(widget, rows ?? []);
      const firstPin = pins[0];
      const lastPin = pins[pins.length - 1];
      const routeUrl = widget.route && widget.route !== "none" && firstPin && lastPin && pins.length >= 2
        ? `https://www.google.com/maps/dir/?api=1&origin=${firstPin.lat},${firstPin.lng}&destination=${lastPin.lat},${lastPin.lng}`
          + (pins.length > 2 ? `&waypoints=${encodeURIComponent(pins.slice(1, -1).slice(0, 8).map((pin) => `${pin.lat},${pin.lng}`).join("|"))}` : "")
          + `&travelmode=${widget.travelMode ?? "driving"}`
        : undefined;
      return (
        <View style={[s.panel, { padding: 14, gap: 8 }]}>
          <View style={s.spread}>
            <WidgetLabel>{widget.label}</WidgetLabel>
            {routeUrl ? <Button size="sm" label="Open route ↗" onPress={() => void Linking.openURL(routeUrl)} /> : null}
          </View>
          {pins.length === 0 ? <Text style={s.muted}>No locations.</Text> : pins.map((pin, index) => (
            <View key={index} style={[s.spread, index > 0 ? s.divider : null]}>
              <View style={[s.row, { flex: 1 }]}>
                <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: pin.color ?? c.accent }} />
                <View style={{ flex: 1 }}>
                  <Text style={s.label} numberOfLines={1}>{pin.label}</Text>
                  <Text style={s.muted}>{pin.category ? `${pin.category} · ` : ""}{pin.lat.toFixed(4)}, {pin.lng.toFixed(4)}</Text>
                </View>
              </View>
              <View style={s.row}>
                {link && pin.row ? <Button size="sm" label="Open" onPress={() => host.follow(link, pin.row)} /> : null}
                <Button size="sm" label="Map ↗" onPress={() => void Linking.openURL(`https://www.google.com/maps/search/?api=1&query=${pin.lat},${pin.lng}`)} />
              </View>
            </View>
          ))}
        </View>
      );
    }
  }
}

function CustomView({ host, c: instance }: { host: Host; c: StudioCustomComponent }) {
  const s = useUi();
  const c = useThemeColors();
  const definition = host.doc.definitions?.[instance.definitionId];
  if (!definition) return <Text style={s.muted}>Missing component definition.</Text>;
  const rows = instance.query ? okRows(host.live?.results[instance.query]) : undefined;
  if (instance.query && !rows) return <QueryNotice host={host} query={instance.query} noun={definition.name.toLowerCase()} />;
  const props = resolveStudioProps(definition, instance, rows?.[0]);
  const horizontal = definition.layout !== "stack";
  const grid = definition.layout === "grid" ? { minWidth: "45%" as const, flexGrow: 1 } : horizontal ? { flexShrink: 1 } : {};
  return (
    <View style={[s.panel, { padding: 14, gap: 10, flexDirection: horizontal ? "row" : "column", flexWrap: horizontal ? "wrap" : "nowrap" }]}>
      {definition.parts.map((part, index) => {
        const raw = part.prop ? props[part.prop] : undefined;
        const text = raw === undefined || raw === null ? part.label ?? "" : displayValue(raw);
        switch (part.kind) {
          case "heading": return <Text key={index} style={[s.subheading, grid, { color: toneColor(c, part.tone) }]}>{text}</Text>;
          case "text": return <Text key={index} style={[s.body, grid]}>{text}</Text>;
          case "badge": return <View key={index} style={grid}><Chip label={text || "—"} tone={toneOf(part.tone)} selected /></View>;
          case "stat":
            return (
              <View key={index} style={[{ gap: 2 }, grid]}>
                {part.label ? <Text style={s.muted}>{part.label}</Text> : null}
                <Text style={{ fontSize: 24, fontWeight: "800", color: toneColor(c, part.tone) }}>{typeof raw === "number" ? formatNumber(raw) : (raw === undefined || raw === null ? "—" : displayValue(raw))}</Text>
              </View>
            );
          case "progress": {
            const n = toNumber(raw) ?? 0;
            const max = part.max ?? 100;
            return (
              <View key={index} style={[{ gap: 4, minWidth: 120 }, grid]}>
                <Text style={s.muted}>{part.label ? `${part.label} · ` : ""}{formatNumber(n)} / {formatNumber(max)}</Text>
                <View style={{ height: 8, borderRadius: 4, backgroundColor: c.panelAlt, overflow: "hidden" }}>
                  <View style={{ width: `${Math.max(0, Math.min(100, (n / max) * 100))}%`, height: "100%", backgroundColor: toneColor(c, part.tone ?? "accent") }} />
                </View>
              </View>
            );
          }
          case "alert": return <View key={index} style={{ width: "100%" }}><Banner tone={toneOf(part.tone ?? "accent")} title={part.label ?? text} body={part.label ? text : undefined} /></View>;
          case "divider": return <View key={index} style={{ height: 1, width: "100%", backgroundColor: c.line }} />;
          case "spacer": return <View key={index} style={{ height: 12, width: 12 }} />;
        }
      })}
    </View>
  );
}

function ComponentView({ host, cid }: { host: Host; cid: ComponentId }) {
  const component = host.doc.components[cid];
  if (!component) return null;
  switch (component.type) {
    case "text": return <MarkdownText text={component.text} />;
    case "link": return <View style={{ alignItems: "flex-start" }}><LinkButton host={host} link={component.link} label={component.label} /></View>;
    case "filters": return <FiltersView host={host} cid={cid} component={component} />;
    case "detail": return <DetailView host={host} component={component} />;
    case "table": return <TableView host={host} cid={cid} component={component} />;
    case "widget": return <WidgetView host={host} cid={cid} c={component} />;
    case "custom": return <CustomView host={host} c={component} />;
  }
}

/* ------------------------------------------------------------------------ */
/* Screen                                                                   */
/* ------------------------------------------------------------------------ */

export default function StudioAppScreen() {
  const router = useRouter();
  const s = useUi();
  const c = useThemeColors();
  const { id } = useLocalSearchParams<{ id: string }>();
  const appId = String(id ?? "") as AppId;
  const { connection, pod } = useHelm();
  const online = connection.state === "online";

  const [app, setApp] = useState<StudioApp>();
  const [appError, setAppError] = useState<string>();
  const [stack, setStack] = useState<NavEntry[]>([]);
  const [live, setLive] = useState<StudioLivePageResult>();
  const [loading, setLoading] = useState(false);
  const [pageError, setPageError] = useState<string>();
  const [selection, setSelection] = useState<Record<string, RowId[]>>({});
  /** The batch action being confirmed, and the published revision whose wording the owner sees. */
  const [confirm, setConfirm] = useState<{ cid: ComponentId; revision: number }>();
  const [acting, setActing] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [reload, setReload] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const request = useRef(0);

  const doc = app?.published ?? undefined;
  const entry = stack[stack.length - 1];

  const loadApp = useCallback(async () => {
    if (pod.getSnapshot().state !== "online") return;
    try {
      const next = await pod.callSystem("studio.get", { appId });
      setApp(next);
      setAppError(undefined);
      const published = next.published;
      setStack((current) => {
        if (!published) return [];
        if (current.length && current.every((item) => published.pages[item.pageId])) return current;
        return [{ pageId: published.homePageId, params: {}, state: {} }];
      });
    } catch (error) {
      setAppError(errorText(error));
    }
  }, [appId, pod]);

  useEffect(() => { if (online) void loadApp(); }, [connection.revision, loadApp, online]);

  const key = entry ? JSON.stringify(entry) : "";
  useEffect(() => {
    if (!doc || !entry || !online) return;
    const ticket = ++request.current;
    setLoading(true);
    setPageError(undefined);
    pod.callSystem("studio.live.page", { appId, pageId: entry.pageId, params: entry.params, state: entry.state })
      .then((result) => { if (ticket === request.current) setLive(result); })
      .catch((error: unknown) => { if (ticket === request.current) setPageError(errorText(error)); })
      .finally(() => { if (ticket === request.current) setLoading(false); });
    // `key` captures the entry; `doc.revision` a new publish.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appId, doc?.revision, key, online, reload]);

  // Selections belong to one page view.
  useEffect(() => setSelection({}), [key]);

  const updateState = useCallback((change: (state: StudioPageState) => StudioPageState) => {
    setStack((current) => current.map((item, index) => index === current.length - 1 ? { ...item, state: change(item.state) } : item));
  }, []);

  const host = useMemo<Host | undefined>(() => {
    if (!doc || !entry) return undefined;
    const current = live && live.pageId === entry.pageId ? live : undefined;
    const params = current?.params ?? {};
    const resolve = (link: StudioLink, row?: StudioRow, value?: unknown) => resolveLink(doc, link, { params, row, value });
    return {
      doc, live: current, loading, entry, params,
      inputs: (cid) => entry.state.inputs?.[cid],
      setInputs: (cid, values) => updateState((state) => {
        const inputs = { ...(state.inputs ?? {}) };
        if (values) inputs[cid] = values; else delete inputs[cid];
        return { ...state, inputs, pages: {} };
      }),
      setPage: (query, page) => updateState((state) => ({ ...state, pages: { ...(state.pages ?? {}), [query]: Math.max(1, page) } })),
      setSort: (query, field) => updateState((state) => {
        const listQuery = doc.queries[query];
        const prior = state.sorts?.[query] ?? (listQuery?.kind === "list" ? listQuery.sort : undefined);
        const dir: "asc" | "desc" = prior?.field === field && prior.dir === "asc" ? "desc" : "asc";
        return { ...state, sorts: { ...(state.sorts ?? {}), [query]: { field, dir } }, pages: { ...(state.pages ?? {}), [query]: 1 } };
      }),
      resolve,
      follow: (link, row, value) => {
        const resolved = resolve(link, row, value);
        if (resolved.kind === "page") {
          if (resolved.appId === doc.id && resolved.pageId) {
            const pageId = resolved.pageId;
            setStack((stackNow) => [...stackNow, { pageId, params: resolved.params, state: {} }]);
          } else {
            router.push(`/studio/${resolved.appId}` as Href);
          }
        } else if (resolved.kind === "url") {
          Linking.openURL(resolved.url).catch(() => setFeedback({ text: "No app can open that link", error: true }));
        } else if (resolved.kind === "site") {
          setFeedback({ text: "Web Apps open in Helm Desktop" });
        } else {
          setFeedback({ text: resolved.reason, error: true });
        }
      },
      selected: (cid) => selection[cid] ?? [],
      toggleSelected: (cid, rowId) => setSelection((now) => {
        const list = now[cid] ?? [];
        const has = list.some((value) => String(value) === String(rowId));
        return { ...now, [cid]: has ? list.filter((value) => String(value) !== String(rowId)) : [...list, rowId] };
      }),
      openAction: (cid) => { setActionError(undefined); setConfirm({ cid, revision: doc.revision }); },
      refresh: () => setReload((count) => count + 1),
      reset: () => updateState((state) => ({ ...state, inputs: {}, pages: {} })),
    };
  }, [doc, entry, live, loading, router, selection, updateState]);

  async function refresh() {
    setRefreshing(true);
    try {
      await loadApp();
      setReload((count) => count + 1);
    } finally {
      setRefreshing(false);
    }
  }

  /* -------------------------------------------------------------- batch action */

  const confirmTable = confirm && doc?.revision === confirm.revision ? doc.components[confirm.cid] : undefined;
  const confirmAction = confirmTable?.type === "table" ? confirmTable.batchAction : undefined;
  const confirmIds = confirm ? selection[confirm.cid] ?? [] : [];
  const confirmRecord = confirmAction?.record && host?.live ? okRows(host.live.results[confirmAction.record])?.[0] : undefined;
  const confirmText = (text: string) => renderConfirmText(text, { count: confirmIds.length, record: confirmRecord });

  // The page data can come from a newer publish than the loaded App.
  const outdated = Boolean(doc && live && live.revision > doc.revision);
  useEffect(() => { if (outdated) void loadApp(); }, [loadApp, outdated]);

  useEffect(() => {
    if (!confirm || acting || !doc || doc.revision === confirm.revision) return;
    setConfirm(undefined);
    setFeedback({ text: "This App was republished. Check the action and confirm it again.", error: true });
  }, [acting, confirm, doc]);

  async function runAction() {
    if (!confirm || !entry || !live || !confirmAction) return;
    setActing(true);
    setActionError(undefined);
    try {
      const result = await pod.callSystem("studio.live.action", {
        appId, pageId: entry.pageId, componentId: confirm.cid, revision: confirm.revision, params: entry.params,
        selectedIds: confirmIds, confirmed: true,
      });
      if (!result.ok) {
        if (result.reason === "stale_revision") void loadApp();
        setActionError(result.reason === "stale_revision" ? `${result.message} Refresh to load the latest version.` : result.message);
        return;
      }
      setConfirm(undefined);
      setSelection((now) => ({ ...now, [confirm.cid]: [] }));
      setFeedback({ text: result.message ?? `${confirmAction.label}: ${result.count} row${result.count === 1 ? "" : "s"} done` });
      setReload((count) => count + 1);
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setActing(false);
    }
  }

  /* -------------------------------------------------------------- render */

  const page = doc && entry ? doc.pages[entry.pageId] : undefined;
  const pages = doc
    ? (Object.entries(doc.pages) as [PageId, AppDoc["pages"][PageId]][]).sort(([a], [b]) => (a === doc.homePageId ? -1 : b === doc.homePageId ? 1 : 0))
    : [];
  const previousEntry = stack.length > 1 ? stack[stack.length - 2] : undefined;
  const previous = previousEntry && doc ? doc.pages[previousEntry.pageId] : undefined;
  const draftPages = app ? Object.keys(app.draft.pages).length : 0;

  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      <BackHeader
        title={app?.summary.name ?? "Studio App"}
        subtitle={doc ? `Live · v${doc.revision}${page ? ` · ${page.name}` : ""}` : app ? "Not published" : undefined}
        onBack={stack.length > 1 ? () => setStack((current) => current.slice(0, -1)) : undefined}
        right={<Button size="sm" tone="ghost" label="↻" accessibilityLabel="Refresh" loading={loading || refreshing} onPress={() => void refresh()} />}
      />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          keyboardShouldPersistTaps="handled" contentContainerStyle={s.page}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={c.muted} colors={[c.accent]} />}
        >
          {!connection.url ? <EmptyState title="No pod paired" body="Pair a pod on the Device tab to run Studio Apps." />
            : !online ? <Banner tone="gold" title="Pod offline" body="This App runs live on your pod. It loads when the pod reconnects." />
              : null}
          {appError ? <Banner tone="red" title="Couldn't open this App" body={appError} /> : null}
          <Feedback {...feedback} />
          {online && !app && !appError ? <View style={s.row}><ActivityIndicator color={c.muted} /><Text style={s.muted}>Opening App…</Text></View> : null}

          {app && !app.published ? (
            <Panel title="Not published yet">
              <Text style={s.body}>This Studio App hasn't been published yet. Publish it in Helm Desktop to run it live on mobile.</Text>
              <Text style={s.muted}>
                Draft v{app.draft.revision} · {draftPages} page{draftPages === 1 ? "" : "s"} · {Object.keys(app.draft.components).length} components
              </Text>
            </Panel>
          ) : null}

          {doc && host && page ? (
            <>
              {app?.summary.hasUnpublishedChanges ? <Text style={s.muted}>Running the published version · newer draft changes stay in Studio.</Text> : null}
              {pages.length > 1 || previous ? (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                  {previous ? <Chip label={`‹ ${previous.name}`} onPress={() => setStack((current) => current.slice(0, -1))} /> : null}
                  {pages.map(([pageId, item]) => {
                    const needsParams = Object.values(item.params ?? {}).some((param) => param.required !== false);
                    const current = pageId === entry?.pageId;
                    return (
                      <Chip key={pageId} label={pageId === doc.homePageId ? `⌂ ${item.name}` : item.name} selected={current}
                        disabled={needsParams && !current}
                        onPress={() => { if (!current) setStack([{ pageId, params: {}, state: {} }]); }} />
                    );
                  })}
                </ScrollView>
              ) : null}
              {pageError ? (
                <Banner tone="red" title="Page failed to load" body={pageError}
                  action={<View style={s.actions}><Button size="sm" label="Retry" onPress={host.refresh} /></View>} />
              ) : null}
              {page.components.length === 0 ? <EmptyState title="Empty page" body="This page has no components yet." /> : null}
              {page.components.map((cid) => <ComponentView key={cid} host={host} cid={cid} />)}
              {host.live ? (
                <Text style={[s.muted, { textAlign: "center", fontSize: 11 }]}>
                  {host.live.calls} MCP call{host.live.calls === 1 ? "" : "s"} · loaded {new Date(host.live.now).toLocaleTimeString()}
                </Text>
              ) : null}
            </>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>

      <ModalSheet
        visible={Boolean(confirm && confirmAction)} onClose={() => { if (!acting) setConfirm(undefined); }}
        title={confirmAction ? confirmText(confirmAction.confirm.title) : undefined}
        footer={confirmAction ? (
          <View style={[s.actions, { justifyContent: "flex-end" }]}>
            <Button label="Cancel" disabled={acting} onPress={() => setConfirm(undefined)} />
            <Button
              tone={confirmAction.tone === "danger" ? "danger" : "primary"} loading={acting} disabled={confirmIds.length === 0}
              label={confirmAction.confirm.confirmLabel ? confirmText(confirmAction.confirm.confirmLabel) : `${confirmAction.label} (${confirmIds.length})`}
              onPress={() => void runAction()}
            />
          </View>
        ) : undefined}
      >
        {confirmAction ? (
          <>
            {confirmAction.confirm.message ? <Text style={s.body}>{confirmText(confirmAction.confirm.message)}</Text> : null}
            <Text style={s.muted}>
              {confirmIds.length} selected row{confirmIds.length === 1 ? "" : "s"} will be sent in one call to {confirmAction.tool}.
            </Text>
            <Feedback text={actionError} error />
          </>
        ) : null}
      </ModalSheet>
    </SafeAreaView>
  );
}
