import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, Switch, Text, TextInput, View, useWindowDimensions } from "react-native";
import {
  appActionId, AutomationUiSpecSchema, filterBlocksSpecForDeclaredActions, isStudioRecordWidget,
  LEGACY_BLOCKS_BUTTONS_CTA, LEGACY_BLOCKS_BUTTONS_NOTICE, readField, resolveStudioProps, studioWidgetOptions,
  type ActionId, type AppBlocksComponent, type AppColumnsComponent, type AppDialogComponent, type AppDoc, type AppSectionComponent, type AppTabsComponent,
  type ComponentId, type QueryId, type StudioCustomComponent, type StudioFormat, type StudioInputValue,
  type StudioLink, type StudioRecordWidget, type StudioRow, type StudioWidgetComponent,
} from "@helm/protocol";
import { parseDate } from "../../lib/dates";
import { useThemeColors } from "../../lib/theme";
import { MarkdownText, NativeBlocksView } from "../chat";
import { Banner, Button, Chip, EmptyState, ModalSheet, StatusDot, monoFont, useUi } from "../ui";
import { ChevronRightIcon } from "../Icons";
import { RecordCommentsPart, RecordHistoryPart } from "./ActivityParts";
import { ChartPart } from "./ChartPart";
import { CodePartSlot } from "./CodePartSlot";
import { DetailPart } from "./DetailPart";
import { FiltersPart } from "./FiltersSheet";
import { FormPart } from "./FormPart";
import { MapPart } from "./MapPart";
import { MediaPart } from "./MediaPart";
import { ConnectionPromptCard, PartErrorCard } from "./PartErrorCard";
import { TablePart } from "./TablePart";
import {
  badgeToneFor, connectionForSlot, displayValue, formatNumber, formatSnapshotStamp, humanizeValue, present, sourceRows,
  toNumber, toneColor, toneOf, type InputValues, type MobileAppHost,
} from "./types";

/* ------------------------------------------------------------------------ */
/* Shared value & link helpers                                              */
/* ------------------------------------------------------------------------ */

function InlineValue({
  host,
  value,
  format,
  link,
  row,
}: {
  host: MobileAppHost;
  value: unknown;
  format?: StudioFormat;
  link?: StudioLink;
  row?: StudioRow;
}) {
  const c = useThemeColors();
  const text = displayValue(value, format);
  if (link && text !== "—") {
    const resolved = host.resolve(link, row, value);
    if (resolved.kind === "page" || resolved.kind === "url" || resolved.kind === "record") {
      return (
        <Pressable accessibilityRole="link" hitSlop={6} onPress={() => host.follow(link, row, value)}>
          <Text style={{ color: c.accent, fontSize: 14, fontWeight: "700", textDecorationLine: "underline" }}>{text}</Text>
        </Pressable>
      );
    }
  }
  if (format === "badge" && text !== "—") {
    return <Chip label={text} tone={badgeToneFor(value)} selected />;
  }
  return (
    <Text selectable style={{ color: text === "—" ? c.muted : c.text, fontSize: 14, fontFamily: format === "mono" ? monoFont : undefined }}>
      {text}
    </Text>
  );
}

function KeyValue({ label, children }: { label: string; children: ReactNode }) {
  const c = useThemeColors();
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
      <Text style={{ color: c.muted, fontSize: 13, width: 104, flexShrink: 0 }} numberOfLines={2}>{label}</Text>
      <View style={{ flex: 1, alignItems: "flex-start", minWidth: 0 }}>{children}</View>
    </View>
  );
}

function LinkButton({
  host,
  link,
  label,
  row,
  value,
  tone = "normal",
  size = "md",
}: {
  host: MobileAppHost;
  link: StudioLink;
  label: string;
  row?: StudioRow;
  value?: unknown;
  tone?: "normal" | "primary" | "accent" | "danger";
  size?: "sm" | "md";
}) {
  const s = useUi();
  const resolved = host.resolve(link, row, value);
  if (resolved.kind === "disabled") {
    return (
      <View style={s.row}>
        <Button size={size} label={label} disabled onPress={() => undefined} />
        <Text style={s.muted}>{resolved.reason}</Text>
      </View>
    );
  }
  if (resolved.kind === "site") {
    return (
      <View style={s.row}>
        <Button size={size} label={label} disabled onPress={() => undefined} />
        <Text style={s.muted}>Opens on your computer</Text>
      </View>
    );
  }
  return (
    <Button
      size={size}
      tone={tone}
      label={resolved.kind === "url" ? `${label} ↗` : `${label} →`}
      onPress={() => host.follow(link, row, value)}
    />
  );
}

function SourceNotice({
  host,
  cid,
  query,
  noun,
}: {
  host: MobileAppHost;
  cid: ComponentId;
  query: QueryId | undefined;
  noun: string;
}) {
  const s = useUi();
  const c = useThemeColors();
  if (!query) return <Text style={s.muted}>Nothing connected to {noun} yet.</Text>;
  const queryDef = host.doc.queries[query];
  const connSlot = queryDef && "connection" in queryDef ? queryDef.connection : undefined;
  const connMatch = connectionForSlot(host.pageData?.connections, connSlot);
  if (connMatch && connMatch.state !== "matched") return null;
  const state = host.pageData?.sources[query];
  if (!state) {
    return host.loading ? (
      <View style={s.row}>
        <ActivityIndicator size="small" color={c.muted} />
        <Text style={s.muted}>Loading {noun}…</Text>
      </View>
    ) : host.offline ? (
      <Text style={s.muted}>You're offline — reconnect to load {noun}.</Text>
    ) : (
      <Text style={s.muted}>No {noun} loaded yet.</Text>
    );
  }
  if (state.status !== "ok") {
    return <PartErrorCard host={host} state={state} queryId={query} componentId={cid} noun={noun} />;
  }
  return null;
}

type StatWidget = Extract<StudioWidgetComponent, { kind: "progress" | "stat" }>;

function isStatWidget(comp: AppDoc["components"][ComponentId] | undefined): comp is StatWidget {
  return Boolean(comp && comp.type === "widget" && comp.kind === "stat");
}

/**
 * Compact horizontal row of KPI stat tiles:
 * - 2–3 numbers sit side-by-side in a single ~64px row at 360–390px normal text so the first record stays above the fold.
 * - At large text (1.3×) or with 4+ numbers, stays a single compact horizontal swipeable strip instead of stacking 300px tall.
 */
function StatStrip({
  host,
  items,
}: {
  host: MobileAppHost;
  items: { cid: ComponentId; widget: StatWidget }[];
}) {
  const s = useUi();
  const c = useThemeColors();
  const { width, fontScale } = useWindowDimensions();
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  // Available inner width inside the 14px-padded page.
  const innerWidth = Math.max(280, Math.min(width, 620) - 28);
  const gap = 8;
  // Stat labels wrap cleanly up to 2 lines so 3 KPI tiles sit side-by-side at 360–390px without clipping.
  const minTileWidth = Math.ceil((items.length <= 2 ? 124 : 96) * Math.min(scale, 1.3));
  const fitsSideBySide = items.length <= 3 && (items.length * minTileWidth + (items.length - 1) * gap) <= innerWidth;

  const renderTile = ({ cid, widget }: { cid: ComponentId; widget: StatWidget }) => {
    const query = widget.query;
    const state = query ? host.pageData?.sources[query] : undefined;
    const rows = sourceRows(state);
    const first = rows?.[0];
    const bound = widget.valueField && first ? readField(first, widget.valueField) : undefined;
    const fallbackCount =
      !widget.valueField && state && (state.status === "ok" || state.status === "cached")
        ? state.total !== undefined
          ? state.total
          : first && typeof first.count === "number"
            ? first.count
            : rows?.length
        : undefined;
    const queryDef = query ? host.doc.queries[query] : undefined;
    const connSlot = queryDef && "connection" in queryDef ? queryDef.connection : undefined;
    const connMatch = connectionForSlot(host.pageData?.connections, connSlot);
    const waitingForConn = Boolean(connMatch && connMatch.state !== "matched");

    if (query && !rows && !waitingForConn && state && state.status !== "ok") {
      return (
        <View key={cid} style={{ width: fitsSideBySide ? undefined : Math.max(220, innerWidth * 0.78), flex: fitsSideBySide ? 1 : undefined, minWidth: 0 }}>
          <PartErrorCard host={host} state={state} queryId={query} componentId={cid} noun={widget.label} />
        </View>
      );
    }

    const raw = waitingForConn
      ? undefined
      : bound !== undefined
        ? bound
        : fallbackCount !== undefined
          ? fallbackCount
          : widget.value;
    const n = toNumber(raw);
    const ink = toneColor(c, widget.tone);
    const showDot = Boolean(widget.tone && widget.tone !== "neutral");
    const showPartSnapshot = Boolean(widget.snapshotAt && !widget.query && !host.shellShowsSnapshotBanner);
    const snapshotLabel = showPartSnapshot ? formatSnapshotStamp(widget.snapshotAt) : undefined;
    const formattedVal = waitingForConn
      ? "—"
      : n !== undefined
        ? widget.decimals !== undefined
          ? `${widget.prefix ?? ""}${n.toLocaleString(undefined, { minimumFractionDigits: widget.decimals, maximumFractionDigits: widget.decimals })}`
          : `${widget.prefix ?? ""}${formatNumber(n)}`
        : raw !== undefined && raw !== null && raw !== ""
          ? `${widget.prefix ?? ""}${displayValue(raw)}`
          : widget.text
            ? widget.text
            : "—";
    const ownWidth = Math.max(
      110,
      Math.ceil((widget.label.trim().length * 7.2 + (showDot ? 14 : 0) + 26) * Math.min(scale, 1.35)),
    );

    return (
      <View
        key={cid}
        style={[
          s.panel,
          {
            flex: fitsSideBySide ? 1 : undefined,
            minWidth: fitsSideBySide ? 0 : ownWidth,
            borderRadius: 14,
            paddingHorizontal: 11,
            paddingVertical: 9,
            gap: 4,
            justifyContent: "space-between",
          },
        ]}
      >
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 5, minWidth: 0 }}>
          {showDot ? <View style={{ marginTop: 4 }}><StatusDot tone={toneOf(widget.tone)} size={6} /></View> : null}
          <Text numberOfLines={2} style={{ color: c.muted, fontSize: 12, lineHeight: 15, flexShrink: 1 }}>
            {widget.label}
          </Text>
        </View>
        <Text
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.75}
          style={{ fontSize: 22, fontWeight: "800", letterSpacing: -0.6, color: waitingForConn ? c.muted : ink, lineHeight: 26, fontVariant: ["tabular-nums"] }}
        >
          {formattedVal}
          {!waitingForConn && widget.unit ? <Text style={{ fontSize: 12, color: c.muted, fontWeight: "600" }}> {widget.unit}</Text> : null}
        </Text>
        {snapshotLabel ? (
          <Text numberOfLines={1} style={[s.muted, { fontSize: 11, marginTop: 2 }]}>{snapshotLabel}</Text>
        ) : null}
      </View>
    );
  };

  if (fitsSideBySide) {
    return (
      <View style={{ flexDirection: "row", alignItems: "stretch", gap }}>
        {items.map(renderTile)}
      </View>
    );
  }

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={{ gap, paddingRight: 4, alignItems: "stretch" }}
    >
      {items.map(renderTile)}
    </ScrollView>
  );
}

/** Render a sequence of parts, automatically grouping consecutive `stat` widgets into one compact `StatStrip`. */
function PartList({
  host,
  ids,
  depth = 0,
  gap = 12,
}: {
  host: MobileAppHost;
  ids: readonly ComponentId[];
  depth?: number;
  gap?: number;
}) {
  const nodes: ReactNode[] = [];
  let i = 0;
  while (i < ids.length) {
    const cid = ids[i]!;
    const comp = host.doc.components[cid];
    if (isStatWidget(comp)) {
      const group: { cid: ComponentId; widget: StatWidget }[] = [{ cid, widget: comp }];
      let j = i + 1;
      while (j < ids.length) {
        const nextId = ids[j]!;
        const nextComp = host.doc.components[nextId];
        if (!isStatWidget(nextComp)) break;
        group.push({ cid: nextId, widget: nextComp });
        j++;
      }
      nodes.push(<StatStrip key={`stats-${cid}`} host={host} items={group} />);
      i = j;
      continue;
    }
    nodes.push(<PartNode key={cid} host={host} cid={cid} depth={depth} />);
    i++;
  }
  return <View style={{ gap }}>{nodes}</View>;
}

/* ------------------------------------------------------------------------ */
/* Containers (section, tabs, columns, dialog)                              */
/* ------------------------------------------------------------------------ */

function SectionContainer({ host, component, depth }: { host: MobileAppHost; component: AppSectionComponent; depth: number }) {
  const s = useUi();
  const c = useThemeColors();
  const [collapsed, setCollapsed] = useState(Boolean(component.collapsed));

  return (
    <View style={[s.panel, { padding: 14, gap: 12 }]}>
      {component.title || component.collapsible ? (
        <Pressable
          disabled={!component.collapsible}
          accessibilityRole={component.collapsible ? "button" : undefined}
          accessibilityState={component.collapsible ? { expanded: !collapsed } : undefined}
          onPress={() => component.collapsible && setCollapsed((prev) => !prev)}
          style={s.spread}
        >
          <View style={{ flex: 1, gap: 2 }}>
            {component.title ? <Text style={[s.label, { fontSize: 16 }]}>{component.title}</Text> : null}
            {component.description ? <Text style={s.muted}>{component.description}</Text> : null}
          </View>
          {component.collapsible ? (
            <Text style={{ color: c.muted, fontSize: 16, fontWeight: "700" }}>{collapsed ? "▸" : "▾"}</Text>
          ) : null}
        </Pressable>
      ) : null}

      {!collapsed ? (
        <PartList host={host} ids={component.children} depth={depth + 1} gap={12} />
      ) : null}
    </View>
  );
}

function TabsContainer({ host, component, depth }: { host: MobileAppHost; component: AppTabsComponent; depth: number }) {
  const s = useUi();
  const [activeId, setActiveId] = useState(component.tabs[0]?.id);
  const currentTab = component.tabs.find((t) => t.id === activeId) ?? component.tabs[0];

  return (
    <View style={{ gap: 12 }}>
      {component.label ? <Text style={s.label}>{component.label}</Text> : null}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
        {component.tabs.map((tab) => (
          <Chip
            key={tab.id}
            label={tab.icon ? `${tab.icon} ${tab.label}` : tab.label}
            selected={tab.id === currentTab?.id}
            tone="accent"
            onPress={() => setActiveId(tab.id)}
          />
        ))}
      </ScrollView>
      {currentTab ? (
        currentTab.children.length === 0 ? (
          <Text style={s.muted}>Nothing on this tab yet.</Text>
        ) : (
          <PartList host={host} ids={currentTab.children} depth={depth + 1} gap={12} />
        )
      ) : null}
    </View>
  );
}

/** On phone widths, stat-only columns become one compact horizontal strip; other columns stack cleanly vertically. */
function ColumnsContainer({ host, component, depth }: { host: MobileAppHost; component: AppColumnsComponent; depth: number }) {
  const statItems: { cid: ComponentId; widget: StatWidget }[] = [];
  let allSingleStats = component.columns.length > 0;
  for (const col of component.columns) {
    if (col.children.length !== 1) {
      allSingleStats = false;
      break;
    }
    const childId = col.children[0]!;
    const childComp = host.doc.components[childId];
    if (!isStatWidget(childComp)) {
      allSingleStats = false;
      break;
    }
    statItems.push({ cid: childId, widget: childComp });
  }
  if (allSingleStats) {
    return <StatStrip host={host} items={statItems} />;
  }
  return (
    <View style={{ gap: 12 }}>
      {component.columns.map((col) => (
        <PartList key={col.id} host={host} ids={col.children} depth={depth + 1} gap={12} />
      ))}
    </View>
  );
}

/** On phone, a dialog opens as a full-height sheet. */
function DialogContainer({ host, component, depth }: { host: MobileAppHost; component: AppDialogComponent; depth: number }) {
  const s = useUi();
  const [open, setOpen] = useState(false);
  const tone = component.triggerTone === "danger" ? "danger" : component.triggerTone === "accent" ? "primary" : "normal";

  return (
    <View style={{ alignItems: "flex-start" }}>
      <Button tone={tone} label={component.triggerLabel ?? component.title} onPress={() => setOpen(true)} />
      <ModalSheet visible={open} onClose={() => setOpen(false)} title={component.title}>
        {component.description ? <Text style={s.muted}>{component.description}</Text> : null}
        <View style={{ gap: 12 }}>
          {component.children.map((childId) => (
            <PartNode key={childId} host={host} cid={childId} depth={depth + 1} />
          ))}
        </View>
      </ModalSheet>
    </View>
  );
}

/* ------------------------------------------------------------------------ */
/* Widgets & Record views                                                   */
/* ------------------------------------------------------------------------ */

function DraftInput({
  value,
  placeholder,
  onCommit,
  keyboardType = "default",
  multiline = false,
  label,
}: {
  value: string;
  placeholder?: string;
  onCommit: (text: string) => void;
  keyboardType?: "default" | "decimal-pad" | "email-address";
  multiline?: boolean;
  label: string;
}) {
  const s = useUi();
  const c = useThemeColors();
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = (typed: string) => { if (typed !== value) onCommit(typed); };
  return (
    <TextInput
      value={text}
      onChangeText={setText}
      onSubmitEditing={(e) => commit(e.nativeEvent.text)}
      onBlur={() => commit(text)}
      placeholder={placeholder}
      placeholderTextColor={c.muted}
      keyboardType={keyboardType}
      multiline={multiline}
      autoCapitalize="none"
      autoCorrect={false}
      returnKeyType={multiline ? "default" : "search"}
      accessibilityLabel={label}
      style={[s.input, multiline && { minHeight: 84, textAlignVertical: "top" }]}
    />
  );
}

function rowLabel(row: StudioRow, field: string | undefined, fallback: string) {
  const value = field ? readField(row, field) : undefined;
  return value === undefined || value === null || value === "" ? fallback : displayValue(value);
}

function RecordWidgetView({ host, cid, widget }: { host: MobileAppHost; cid: ComponentId; widget: StudioRecordWidget }) {
  const s = useUi();
  const c = useThemeColors();
  const [pick, setPick] = useState(0);
  const [open, setOpen] = useState<number>();
  const state = widget.query ? host.pageData?.sources[widget.query] : undefined;
  const rows = sourceRows(state);

  if (!rows) return <SourceNotice host={host} cid={cid} query={widget.query} noun={widget.label} />;
  if (rows.length === 0) return <Text style={s.muted}>Nothing to show.</Text>;

  const link = widget.link;
  const follow = (row: StudioRow) => (link ? () => host.follow(link, row) : undefined);
  const fields = (row: StudioRow) => Object.entries(row).filter(([, value]) => value === null || typeof value !== "object").slice(0, 12);

  switch (widget.kind) {
    case "calendar":
    case "timeline": {
      const dated = rows
        .map((row) => {
          const raw = widget.valueField ? readField(row, widget.valueField) : undefined;
          const time = typeof raw === "string" || typeof raw === "number" ? parseDate(raw).getTime() : Number.NaN;
          return { row, time };
        })
        .sort((a, b) => (widget.kind === "timeline" ? (b.time || 0) - (a.time || 0) : (a.time || 0) - (b.time || 0)));
      let lastDay = "";
      return (
        <View style={[s.panel, { padding: 14, gap: 8 }]}>
          {dated.map(({ row, time }, index) => {
            const valid = Number.isFinite(time);
            const day = valid ? new Date(time).toDateString() : "No date";
            const header = widget.kind === "calendar" && day !== lastDay ? day : undefined;
            lastDay = day;
            const category = widget.categoryField ? readField(row, widget.categoryField) : undefined;
            const onPress = follow(row);
            const when = valid
              ? widget.kind === "calendar"
                ? new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
                : new Date(time).toLocaleString()
              : "—";
            return (
              <View key={index} style={{ gap: 4 }}>
                {header ? <Text style={[s.label, { color: c.accent, marginTop: index ? 6 : 0 }]}>{header}</Text> : null}
                <Pressable disabled={!onPress} onPress={onPress} style={{ flexDirection: "row", gap: 10, alignItems: "flex-start" }}>
                  <View style={{ paddingTop: 6 }}><StatusDot tone={widget.kind === "timeline" ? "violet" : "accent"} /></View>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={[s.body, onPress ? { color: c.accent, fontWeight: "700" } : null]}>{rowLabel(row, widget.labelField, `Entry ${index + 1}`)}</Text>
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
        <View style={[s.panel, { padding: 14, gap: 10 }]}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
            {rows.map((row, index) => (
              <Chip key={index} label={rowLabel(row, widget.labelField, `Tab ${index + 1}`)} selected={index === pick} onPress={() => setPick(index)} />
            ))}
          </ScrollView>
          {present(headline) ? <Text style={s.subheading}>{displayValue(headline)}</Text> : null}
          {widget.categoryField ? (
            <View style={{ alignItems: "flex-start" }}><InlineValue host={host} value={readField(current, widget.categoryField)} format="badge" /></View>
          ) : null}
          {fields(current).map(([key, value]) => (
            <KeyValue key={key} label={humanizeValue(key)}><InlineValue host={host} value={value} /></KeyValue>
          ))}
          {link ? <View style={{ alignItems: "flex-start" }}><LinkButton host={host} link={link} label="Open" row={current} size="sm" /></View> : null}
        </View>
      );
    }
    case "accordion":
      return (
        <View style={{ gap: 8 }}>
          {rows.map((row, index) => {
            const expanded = open === index;
            const summary = widget.valueField ? readField(row, widget.valueField) : undefined;
            const badge = widget.categoryField ? readField(row, widget.categoryField) : undefined;
            return (
              <View key={index} style={[s.panel, { padding: 12, gap: 8 }]}>
                <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setOpen(expanded ? undefined : index)} style={s.spread}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={s.label}>{rowLabel(row, widget.labelField, `Item ${index + 1}`)}</Text>
                    {present(summary) ? <Text style={s.muted} numberOfLines={expanded ? undefined : 1}>{displayValue(summary)}</Text> : null}
                  </View>
                  {present(badge) ? <Chip label={displayValue(badge, "badge")} tone={badgeToneFor(badge)} selected /> : null}
                  <Text style={{ color: c.muted, fontSize: 16 }}>{expanded ? "▾" : "▸"}</Text>
                </Pressable>
                {expanded ? (
                  <View style={{ gap: 6 }}>
                    {fields(row).map(([key, value]) => (
                      <KeyValue key={key} label={humanizeValue(key)}><InlineValue host={host} value={value} /></KeyValue>
                    ))}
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
        const lbl = rowLabel(row, widget.labelField, "");
        if (!lbl) continue;
        const count = toNumber(widget.valueField ? readField(row, widget.valueField) : undefined);
        const prior = tags.get(lbl);
        tags.set(lbl, { count: (prior?.count ?? 0) + (count ?? (widget.valueField ? 0 : 1)), row: prior?.row ?? row });
      }
      return (
        <View style={s.actions}>
          {[...tags.entries()].map(([lbl, { count, row }]) => (
            <Chip key={lbl} label={count ? `${lbl} · ${formatNumber(count)}` : lbl} tone="accent" selected onPress={follow(row)} />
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
              {rows.map((row, index) => (
                <Chip key={index} label={rowLabel(row, widget.labelField, `Record ${index + 1}`)} selected={index === pick} onPress={() => setPick(index)} />
              ))}
            </ScrollView>
          ) : null}
          {present(language) ? <View style={{ alignItems: "flex-start" }}><Chip label={displayValue(language)} /></View> : null}
          <ScrollView horizontal style={{ backgroundColor: c.bg, borderRadius: 12, borderWidth: 1, borderColor: c.line }} contentContainerStyle={{ padding: 12 }}>
            <Text selectable style={{ fontFamily: monoFont, fontSize: 12, color: c.text }}>{text.slice(0, 20_000) || "(empty)"}</Text>
          </ScrollView>
        </View>
      );
    }
  }
}

function WidgetPart({ host, cid, widget }: { host: MobileAppHost; cid: ComponentId; widget: StudioWidgetComponent }) {
  const s = useUi();
  const c = useThemeColors();

  if (widget.kind === "map") return <MapPart host={host} cid={cid} widget={widget} />;
  if (
    widget.kind === "barChart" || widget.kind === "lineChart" || widget.kind === "areaChart"
    || widget.kind === "pieChart" || widget.kind === "donutChart"
  ) {
    return <ChartPart host={host} cid={cid} widget={widget} />;
  }
  if (isStudioRecordWidget(widget)) {
    return (
      <View style={{ gap: 8 }}>
        <Text style={s.label}>{widget.label}</Text>
        <RecordWidgetView host={host} cid={cid} widget={widget} />
      </View>
    );
  }

  const values = host.inputs(cid);
  const value = values?.value;
  const set = (next: StudioInputValue | undefined) =>
    host.setInputs(cid, next === undefined || next === "" || (Array.isArray(next) && next.length === 0) ? undefined : { value: next });
  const query = "query" in widget ? widget.query : undefined;
  const state = query ? host.pageData?.sources[query] : undefined;
  const rows = sourceRows(state);
  const first = rows?.[0];
  const valueField = "valueField" in widget ? widget.valueField : undefined;
  const bound = valueField && first ? readField(first, valueField) : undefined;
  const notice = query && !rows ? <SourceNotice host={host} cid={cid} query={query} noun={widget.label} /> : null;
  const link = "link" in widget ? widget.link : undefined;

  switch (widget.kind) {
    case "switch":
    case "checkbox":
      return (
        <View style={[s.panel, s.spread, { padding: 14 }]}>
          <Text style={s.label}>{widget.label}</Text>
          <Switch
            accessibilityLabel={widget.label}
            value={value === true}
            onValueChange={(on) => set(on ? true : undefined)}
            thumbColor={value === true ? c.green : c.muted}
            trackColor={{ false: c.line, true: c.greenDark }}
          />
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
      const placeholder = widget.placeholder
        ? widget.placeholder
        : widget.kind === "date"
          ? "YYYY-MM-DD"
          : widget.kind === "time"
            ? "HH:MM"
            : widget.kind === "dateTime"
              ? "YYYY-MM-DDTHH:MM"
              : widget.kind === "color"
                ? "#336699"
                : widget.label;
      return (
        <View style={{ gap: 6 }}>
          <Text style={s.label}>{widget.label}</Text>
          <DraftInput
            label={widget.label}
            value={typeof value === "string" ? value : ""}
            placeholder={placeholder}
            multiline={widget.kind === "textarea"}
            keyboardType={widget.kind === "email" ? "email-address" : "default"}
            onCommit={(text) => set(text.trim() || undefined)}
          />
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
          <Text style={s.label}>{widget.label}</Text>
          <View style={s.row}>
            <View style={{ flex: 1 }}>
              <DraftInput label={`${widget.label} from`} value={typeof values?.start === "string" ? values.start : ""} placeholder="From YYYY-MM-DD" onCommit={(text) => commit("start", text)} />
            </View>
            <Text style={s.muted}>to</Text>
            <View style={{ flex: 1 }}>
              <DraftInput label={`${widget.label} to`} value={typeof values?.end === "string" ? values.end : ""} placeholder="To YYYY-MM-DD" onCommit={(text) => commit("end", text)} />
            </View>
          </View>
        </View>
      );
    }
    case "number":
    case "slider": {
      const range = [widget.min !== undefined ? `min ${widget.min}` : "", widget.max !== undefined ? `max ${widget.max}` : ""].filter(Boolean).join(" · ");
      return (
        <View style={{ gap: 6 }}>
          <View style={s.spread}>
            <Text style={s.label}>{widget.label}</Text>
            {range ? <Text style={s.muted}>{range}</Text> : null}
          </View>
          <DraftInput
            label={widget.label}
            value={typeof value === "number" ? String(value) : ""}
            placeholder="Any"
            keyboardType="decimal-pad"
            onCommit={(text) => {
              let n = toNumber(text);
              if (n !== undefined && widget.min !== undefined) n = Math.max(widget.min, n);
              if (n !== undefined && widget.max !== undefined) n = Math.min(widget.max, n);
              set(n);
            }}
          />
        </View>
      );
    }
    case "rating": {
      const max = Math.max(1, Math.min(10, Math.round(widget.max ?? 5)));
      const current = typeof value === "number" ? value : 0;
      return (
        <View style={{ gap: 6 }}>
          <Text style={s.label}>{widget.label}</Text>
          <View style={s.row}>
            {Array.from({ length: max }, (_, idx) => idx + 1).map((n) => (
              <Pressable key={n} accessibilityRole="button" accessibilityLabel={`${n} of ${max}`} hitSlop={4} onPress={() => set(n === current ? undefined : n)}>
                <Text style={{ fontSize: 28, color: n <= current ? c.gold : c.line }}>★</Text>
              </Pressable>
            ))}
            <Text style={s.muted}>{current ? `${current} of ${max}` : "Any"}</Text>
          </View>
        </View>
      );
    }
    case "select":
    case "radio":
    case "segmented":
    case "multiselect": {
      if (notice) return <View style={{ gap: 6 }}><Text style={s.label}>{widget.label}</Text>{notice}</View>;
      const options = studioWidgetOptions(widget, rows ?? []);
      const multi = widget.kind === "multiselect";
      const list = Array.isArray(value) ? value : [];
      return (
        <View style={{ gap: 6 }}>
          <Text style={s.label}>{widget.label}</Text>
          {options.length === 0 ? <Text style={s.muted}>No choices.</Text> : (
            <View style={s.actions}>
              {options.map((opt) => {
                const selected = multi
                  ? list.some((entry) => String(entry) === String(opt.value))
                  : value !== undefined && value !== null && !Array.isArray(value) && String(value) === String(opt.value);
                return (
                  <Chip
                    key={String(opt.value)}
                    label={opt.label}
                    selected={selected}
                    onPress={() =>
                      multi
                        ? set(selected ? list.filter((entry) => String(entry) !== String(opt.value)) : [...list, opt.value])
                        : set(selected ? undefined : opt.value)
                    }
                  />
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
      const text = bound === undefined ? widget.text : widget.kind === "badge" ? humanizeValue(displayValue(bound)) : displayValue(bound);
      if (widget.kind === "heading") {
        return <Text style={{ fontSize: 16, fontWeight: "700", lineHeight: 22, letterSpacing: -0.2, color: toneColor(c, widget.tone) }}>{text}</Text>;
      }
      if (widget.kind === "markdown") return text.trim() ? <MarkdownText text={text} /> : null;
      if (widget.kind === "badge") return <View style={{ alignItems: "flex-start" }}><Chip label={text || "—"} tone={toneOf(widget.tone)} selected /></View>;
      return <Banner tone={toneOf(widget.tone ?? "accent")} title={widget.label} body={text} />;
    }
    case "divider":
      return <View style={{ paddingVertical: Math.round((widget.height ?? 8) / 2) }}><View style={{ height: 1, backgroundColor: c.line }} /></View>;
    case "spacer":
      return <View style={{ height: widget.height ?? 20 }} />;
    case "button": {
      const tone = widget.tone === "danger" ? "danger" : widget.tone === "accent" ? "primary" : "normal";
      if (widget.action === "refresh") {
        return <View style={{ alignItems: "flex-start" }}><Button tone={tone} label={`↻ ${widget.label}`} loading={host.loading} disabled={host.offline} onPress={host.refresh} /></View>;
      }
      if (widget.action === "reset") {
        const active = Object.keys(host.entry.state.inputs ?? {}).length > 0;
        return <View style={{ alignItems: "flex-start" }}><Button tone={tone} label={widget.label} disabled={!active} onPress={host.reset} /></View>;
      }
      if (widget.action === "tool") {
        const declared = widget.actionId ? host.doc.actions?.[widget.actionId] : widget.toolAction;
        const actionKey = appActionId({ kind: "button", componentId: cid, component: widget });
        return (
          <View style={{ alignItems: "flex-start" }}>
            <Button
              tone={tone}
              label={widget.label}
              disabled={host.offline || !declared || !actionKey}
              onPress={() => {
                if (!declared || !actionKey) return;
                host.runAction({
                  actionKey,
                  label: declared.label || widget.label,
                  tone: declared.tone,
                  componentId: cid,
                  actionId: widget.actionId,
                  confirm: declared.confirm,
                });
              }}
            />
          </View>
        );
      }
      return widget.link
        ? <View style={{ alignItems: "flex-start" }}><LinkButton host={host} link={widget.link} label={widget.label} tone={tone} /></View>
        : <View style={{ alignItems: "flex-start" }}><Button label={widget.label} disabled onPress={() => undefined} /></View>;
    }
    case "progress":
    case "stat": {
      if (notice) return notice;
      const raw = bound !== undefined ? bound : widget.value;
      const n = toNumber(raw);
      const showPartSnapshot = Boolean(widget.snapshotAt && !widget.query && !host.shellShowsSnapshotBanner);
      const snapshotLabel = showPartSnapshot ? formatSnapshotStamp(widget.snapshotAt) : undefined;
      if (widget.kind === "stat") {
        return <StatStrip host={host} items={[{ cid, widget }]} />;
      }
      const max = widget.max ?? 100;
      const percent = n === undefined ? 0 : Math.max(0, Math.min(100, (n / max) * 100));
      return (
        <View style={[s.panel, { padding: 14, gap: 8 }]}>
          <View style={s.spread}>
            <Text style={s.label}>{widget.label}</Text>
            <Text style={s.muted}>{n === undefined ? "—" : formatNumber(n)} / {formatNumber(max)}{widget.unit ? ` ${widget.unit}` : ""}</Text>
          </View>
          <View accessibilityRole="progressbar" style={{ height: 8, borderRadius: 4, backgroundColor: c.panelAlt, overflow: "hidden" }}>
            <View style={{ width: `${percent}%`, height: "100%", borderRadius: 4, backgroundColor: toneColor(c, widget.tone ?? "accent") }} />
          </View>
          {snapshotLabel ? <Text style={[s.muted, { fontSize: 11 }]}>{snapshotLabel}</Text> : null}
        </View>
      );
    }
    case "list":
    case "cards":
    case "kanban": {
      if (notice) return <View style={{ gap: 6 }}><Text style={s.label}>{widget.label}</Text>{notice}</View>;
      const items = (rows ?? []).map((row, idx) => ({
        row,
        idx,
        label: rowLabel(row, widget.labelField, `Item ${idx + 1}`),
        value: widget.valueField ? readField(row, widget.valueField) : undefined,
        category: widget.categoryField ? readField(row, widget.categoryField) : undefined,
      }));
      const renderItem = (entry: (typeof items)[number], compact = false) => {
        const onPress = link ? () => host.follow(link, entry.row) : undefined;
        return (
          <Pressable
            key={entry.idx}
            disabled={!onPress}
            onPress={onPress}
            style={({ pressed }) => [compact ? s.panelClear : s.panel, { padding: 12, gap: 5, opacity: pressed ? 0.75 : 1 }]}
          >
            <View style={s.spread}>
              <Text style={[s.label, { flex: 1, fontSize: 15 }]} numberOfLines={2}>{entry.label}</Text>
              {widget.kind !== "kanban" && present(entry.category) ? (
                <Chip label={displayValue(entry.category, "badge")} tone={badgeToneFor(entry.category)} selected />
              ) : null}
              {onPress ? <ChevronRightIcon size={15} color={c.muted} /> : null}
            </View>
            {present(entry.value) ? <Text style={s.muted} numberOfLines={3}>{displayValue(entry.value)}</Text> : null}
          </Pressable>
        );
      };
      if (items.length === 0) {
        return (
          <View style={s.panel}>
            <Text style={s.label}>{widget.label}</Text>
            <EmptyState title="Nothing here yet" body={widget.emptyText ?? "Nothing to show right now."} />
          </View>
        );
      }
      if (widget.kind === "kanban") {
        const lanes = new Map<string, typeof items>();
        for (const entry of items) {
          const lane = present(entry.category) ? displayValue(entry.category, "badge") : "Other";
          lanes.set(lane, [...(lanes.get(lane) ?? []), entry]);
        }
        return (
          <View style={{ gap: 8 }}>
            <Text style={[s.label, { fontSize: 15 }]}>{widget.label}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10 }}>
              {[...lanes.entries()].map(([lane, entries]) => (
                <View key={lane} style={{ width: 248, gap: 8, backgroundColor: c.panelAlt, borderRadius: 16, borderWidth: 1, borderColor: c.line, padding: 10 }}>
                  <View style={s.spread}>
                    <Text style={s.label}>{lane}</Text>
                    <Text style={s.muted}>{entries.length}</Text>
                  </View>
                  {entries.map((entry) => renderItem(entry))}
                </View>
              ))}
            </ScrollView>
          </View>
        );
      }
      return (
        <View style={{ gap: 8 }}>
          <Text style={[s.label, { fontSize: 15 }]}>{widget.label}</Text>
          {items.map((entry) => renderItem(entry, widget.kind === "list"))}
        </View>
      );
    }
  }
}

function CustomPart({ host, cid, instance }: { host: MobileAppHost; cid: ComponentId; instance: StudioCustomComponent }) {
  const s = useUi();
  const c = useThemeColors();
  const definition = host.doc.definitions?.[instance.definitionId];
  if (!definition) return <Text style={s.muted}>Part definition is missing.</Text>;
  const state = instance.query ? host.pageData?.sources[instance.query] : undefined;
  const rows = sourceRows(state);
  if (instance.query && !rows) return <SourceNotice host={host} cid={cid} query={instance.query} noun={definition.name.toLowerCase()} />;
  const props = resolveStudioProps(definition, instance, rows?.[0]);
  const horizontal = definition.layout !== "stack";
  const grid = definition.layout === "grid" ? { minWidth: "44%" as const, flexGrow: 1 } : horizontal ? { flexShrink: 1 } : {};
  return (
    <View style={[s.panel, { padding: 14, gap: 10, flexDirection: horizontal ? "row" : "column", flexWrap: horizontal ? "wrap" : "nowrap" }]}>
      {definition.parts.map((part, idx) => {
        const raw = part.prop ? props[part.prop] : undefined;
        const text = raw === undefined || raw === null ? part.label ?? "" : displayValue(raw);
        switch (part.kind) {
          case "heading": return <Text key={idx} style={[s.subheading, grid, { color: toneColor(c, part.tone) }]}>{text}</Text>;
          case "text": return <Text key={idx} style={[s.body, grid]}>{text}</Text>;
          case "badge": return <View key={idx} style={grid}><Chip label={text || "—"} tone={toneOf(part.tone)} selected /></View>;
          case "stat":
            return (
              <View key={idx} style={[{ gap: 2 }, grid]}>
                {part.label ? <Text style={s.muted}>{part.label}</Text> : null}
                <Text style={{ fontSize: 24, fontWeight: "800", color: toneColor(c, part.tone) }}>
                  {typeof raw === "number" ? formatNumber(raw) : (raw === undefined || raw === null ? "—" : displayValue(raw))}
                </Text>
              </View>
            );
          case "progress": {
            const n = toNumber(raw) ?? 0;
            const max = part.max ?? 100;
            return (
              <View key={idx} style={[{ gap: 4, minWidth: 120 }, grid]}>
                <Text style={s.muted}>{part.label ? `${part.label} · ` : ""}{formatNumber(n)} / {formatNumber(max)}</Text>
                <View style={{ height: 8, borderRadius: 4, backgroundColor: c.panelAlt, overflow: "hidden" }}>
                  <View style={{ width: `${Math.max(0, Math.min(100, (n / max) * 100))}%`, height: "100%", backgroundColor: toneColor(c, part.tone ?? "accent") }} />
                </View>
              </View>
            );
          }
          case "alert":
            return <View key={idx} style={{ width: "100%" }}><Banner tone={toneOf(part.tone ?? "accent")} title={part.label ?? text} body={part.label ? text : undefined} /></View>;
          case "divider":
            return <View key={idx} style={{ height: 1, width: "100%", backgroundColor: c.line }} />;
          case "spacer":
            return <View key={idx} style={{ height: 12, width: 12 }} />;
        }
      })}
    </View>
  );
}

/* ------------------------------------------------------------------------ */
/* Recursive part dispatcher                                                */
/* ------------------------------------------------------------------------ */

function BlocksPart({ host, cid, component }: { host: MobileAppHost; cid: ComponentId; component: AppBlocksComponent }) {
  const s = useUi();
  const state = component.query ? host.pageData?.sources[component.query] : undefined;

  const parsedBase = state?.data ? AutomationUiSpecSchema.safeParse(state.data) : null;
  const baseSpec = parsedBase?.success ? parsedBase.data : null;
  const filtered = baseSpec ? filterBlocksSpecForDeclaredActions(baseSpec, host.doc.actions) : null;
  const activeSpec = filtered?.spec ?? null;

  if (!activeSpec) {
    if (!state) {
      return host.loading ? (
        <View style={[s.panel, { padding: 16, alignItems: "center" }]}><ActivityIndicator /></View>
      ) : (
        <Text style={s.muted}>{component.emptyText ?? "Nothing to show yet."}</Text>
      );
    }
    if (state.status !== "ok") {
      const hasPendingConn = Boolean(host.pageData?.connections.some((c) => c.state !== "matched"));
      if (state.errorKind === "not_signed_in" && hasPendingConn) {
        return null;
      }
      return <PartErrorCard host={host} state={state} {...(component.query ? { queryId: component.query } : {})} componentId={cid} noun={component.title ?? "live page"} />;
    }
    return <Text style={s.muted}>{component.emptyText ?? "Nothing to show yet."}</Text>;
  }

  const blockParams: Record<string, unknown> = { ...host.params, ...(host.inputs(cid) ?? {}) };

  return (
    <View style={{ gap: 10 }}>
      <NativeBlocksView
        spec={activeSpec}
        params={blockParams}
        busy={host.loading}
        draftKeyPrefix={`app:${host.appId}:${cid}`}
        draftOwner={{ appId: host.appId, ...(host.company ? { company: host.company } : {}) }}
        onParamsChange={(next) => {
          const cleaned: InputValues = {};
          for (const [k, v] of Object.entries(next)) {
            if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") cleaned[k] = v;
          }
          host.setInputs(cid, Object.keys(cleaned).length ? cleaned : undefined);
        }}
        onAction={(actionName, payload) => {
          const actionId = actionName as ActionId;
          const declared = host.doc.actions?.[actionId];
          if (!declared) return;
          host.runAction({
            actionKey: actionId,
            actionId,
            label: declared.label,
            componentId: cid,
            args: payload ?? {},
            ...(payload ? { row: payload as StudioRow } : {}),
          });
        }}
      />
      {filtered?.hasUndeclaredActions ? (
        <View style={[s.panel, { padding: 12, gap: 8 }]}>
          <Text style={s.body}>{LEGACY_BLOCKS_BUTTONS_NOTICE}</Text>
          <View style={{ alignItems: "flex-start" }}>
            <Button
              size="sm"
              label={LEGACY_BLOCKS_BUTTONS_CTA}
              onPress={() => {
                const names = filtered.removedActions.length ? ` (${filtered.removedActions.join(", ")})` : "";
                host.fixWithHelm({
                  componentId: cid,
                  ...(component.query ? { queryId: component.query } : {}),
                  label: component.title ?? "Buttons",
                  detail: LEGACY_BLOCKS_BUTTONS_NOTICE,
                  prompt: `${LEGACY_BLOCKS_BUTTONS_NOTICE}${names}. Read the old onAction code in this page's script and declare matching app actions (doc.actions) with their tools and arguments.`,
                });
              }}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

export function PartNode({ host, cid, depth = 0 }: { host: MobileAppHost; cid: ComponentId; depth?: number }) {
  if (depth > 8) return null;
  const component = host.doc.components[cid];
  if (!component) return null;

  switch (component.type) {
    case "filters": return <FiltersPart host={host} cid={cid} component={component} />;
    case "table": return <TablePart host={host} cid={cid} component={component} />;
    case "detail": return <DetailPart host={host} cid={cid} component={component} />;
    case "form": return <FormPart host={host} cid={cid} component={component} />;
    case "section": return <SectionContainer host={host} component={component} depth={depth} />;
    case "tabs": return <TabsContainer host={host} component={component} depth={depth} />;
    case "columns": return <ColumnsContainer host={host} component={component} depth={depth} />;
    case "dialog": return <DialogContainer host={host} component={component} depth={depth} />;
    case "code": return <CodePartSlot host={host} cid={cid} component={component} />;
    case "blocks": return <BlocksPart host={host} cid={cid} component={component} />;
    case "recordHistory": return <RecordHistoryPart host={host} component={component} />;
    case "recordComments": return <RecordCommentsPart host={host} cid={cid} component={component} />;
    case "media": return <MediaPart host={host} cid={cid} component={component} />;
    case "widget": return <WidgetPart host={host} cid={cid} widget={component} />;
    case "custom": return <CustomPart host={host} cid={cid} instance={component} />;
  }
}

export function AppPageRenderer({ host }: { host: MobileAppHost }) {
  const page = host.doc.pages[host.entry.pageId];
  if (!page) {
    return <EmptyState title="Page not found" body="This page isn't part of the app anymore." />;
  }
  if (page.components.length === 0) {
    return (
      <EmptyState
        title="Nothing on this page yet"
        body={page.emptyText ?? "Tap Change at the top to say what should be here."}
      />
    );
  }
  // Show one calm connection question per unique non-matched slot at the top of the page.
  const pendingConnections: NonNullable<typeof host.pageData>["connections"] = [];
  const seenSlots = new Set<string>();
  for (const conn of host.pageData?.connections ?? []) {
    if (conn.state === "matched" || seenSlots.has(conn.slot)) continue;
    seenSlots.add(conn.slot);
    pendingConnections.push(conn);
  }

  // Skip a leading heading widget that repeats the app name already shown in the phone header.
  const visibleIds = page.components.filter((cid, idx) => {
    if (idx !== 0) return true;
    const comp = host.doc.components[cid];
    if (comp?.type === "widget" && comp.kind === "heading" && !comp.valueField) {
      return comp.text.trim().toLowerCase() !== host.doc.name.trim().toLowerCase();
    }
    return true;
  });

  return (
    <View style={{ gap: 12 }}>
      {pendingConnections.map((conn) => (
        <ConnectionPromptCard
          key={conn.slot}
          match={conn}
          offline={host.offline}
          onBind={host.bindSlot}
          onRefresh={host.refresh}
        />
      ))}
      <PartList host={host} ids={visibleIds} gap={12} />
    </View>
  );
}
