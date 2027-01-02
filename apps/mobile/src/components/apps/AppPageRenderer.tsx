import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Switch, View, useWindowDimensions } from "react-native";
import {
  appActionId, AutomationUiSpecSchema, filterBlocksSpecForDeclaredActions, isStudioRecordWidget,
  LEGACY_BLOCKS_BUTTONS_CTA, LEGACY_BLOCKS_BUTTONS_NOTICE, readField, resolveStudioProps, studioWidgetOptions,
  type ActionId, type AppBlocksComponent, type AppColumnsComponent, type AppDialogComponent, type AppDoc, type AppSectionComponent, type AppTabsComponent,
  type ComponentId, type QueryId, type StudioCustomComponent, type StudioFormat, type StudioInputValue,
  type StudioLink, type StudioRecordWidget, type StudioRow, type StudioWidgetComponent,
} from "@helm/protocol";
import { parseDate } from "../../lib/dates";
import { layout, radius, space, useThemeColors } from "../../lib/theme";
import { MarkdownText, NativeBlocksView } from "../chat";
import { Button, EmptyState, Field, FilterStrip, Icon, Sheet, StatusDot, Text } from "../kit";
import { RecordCommentsPart, RecordHistoryPart } from "./ActivityParts";
import { AppBadge, AppNotice, AppOptionPill } from "./AppPrimitives";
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
  const text = displayValue(value, format);
  if (link && text !== "—") {
    const resolved = host.resolve(link, row, value);
    if (resolved.kind === "page" || resolved.kind === "url" || resolved.kind === "record") {
      return (
        <Pressable accessibilityRole="link" hitSlop={6} onPress={() => host.follow(link, row, value)}>
          <Text variant="meta" weight="medium" tone="accent" style={styles.underline}>
            {text}
          </Text>
        </Pressable>
      );
    }
  }
  if (format === "badge" && text !== "—") {
    return <AppBadge label={text} tone={badgeToneFor(value)} />;
  }
  return (
    <Text selectable variant="meta" tone={text === "—" ? "muted" : "default"} mono={format === "mono"}>
      {text}
    </Text>
  );
}

function KeyValue({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={styles.kvRow}>
      <Text variant="meta" tone="muted" numberOfLines={2} style={styles.kvLabel}>
        {label}
      </Text>
      <View style={styles.kvValue}>{children}</View>
    </View>
  );
}

function LinkButton({
  host,
  link,
  label,
  row,
  value,
  tone = "secondary",
  size = "md",
}: {
  host: MobileAppHost;
  link: StudioLink;
  label: string;
  row?: StudioRow;
  value?: unknown;
  tone?: "secondary" | "primary" | "accent" | "danger";
  size?: "sm" | "md";
}) {
  const resolved = host.resolve(link, row, value);
  if (resolved.kind === "disabled") {
    return (
      <View style={styles.inlineRow}>
        <Button size={size} label={label} disabled onPress={() => undefined} />
        <Text variant="meta" tone="muted">{resolved.reason}</Text>
      </View>
    );
  }
  if (resolved.kind === "site") {
    return (
      <View style={styles.inlineRow}>
        <Button size={size} label={label} disabled onPress={() => undefined} />
        <Text variant="meta" tone="muted">Opens on your computer</Text>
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
  const c = useThemeColors();
  if (!query) return <Text variant="meta" tone="muted">Nothing connected to {noun} yet.</Text>;
  const queryDef = host.doc.queries[query];
  const connSlot = queryDef && "connection" in queryDef ? queryDef.connection : undefined;
  const connMatch = connectionForSlot(host.pageData?.connections, connSlot);
  if (connMatch && connMatch.state !== "matched") return null;
  const state = host.pageData?.sources[query];
  if (!state) {
    return host.loading ? (
      <View style={styles.inlineRow}>
        <ActivityIndicator size="small" color={c.subtle} />
        <Text variant="meta" tone="muted">Loading {noun}…</Text>
      </View>
    ) : host.offline ? (
      <Text variant="meta" tone="muted">You&apos;re offline — reconnect to load {noun}.</Text>
    ) : (
      <Text variant="meta" tone="muted">No {noun} loaded yet.</Text>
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
 * Compact horizontal row of flat KPI stat tiles (`c.surface`, no borders).
 * Fits 2–3 numbers side-by-side at 360–412 px; falls back to an inline horizontal strip at 1.3× or 4+ tiles.
 */
function StatStrip({
  host,
  items,
}: {
  host: MobileAppHost;
  items: { cid: ComponentId; widget: StatWidget }[];
}) {
  const c = useThemeColors();
  const { width, fontScale } = useWindowDimensions();
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  const innerWidth = Math.max(280, Math.min(width, layout.maxContentWidth) - space.gutter * 2);
  const gap = space.sm;

  const errored: { cid: ComponentId; widget: StatWidget; query: QueryId; state: NonNullable<NonNullable<MobileAppHost["pageData"]>["sources"][QueryId]> }[] = [];
  const healthy: { cid: ComponentId; widget: StatWidget }[] = [];
  for (const item of items) {
    const query = item.widget.query;
    const state = query ? host.pageData?.sources[query] : undefined;
    const rows = sourceRows(state);
    const queryDef = query ? host.doc.queries[query] : undefined;
    const connSlot = queryDef && "connection" in queryDef ? queryDef.connection : undefined;
    const connMatch = connectionForSlot(host.pageData?.connections, connSlot);
    const waitingForConn = Boolean(connMatch && connMatch.state !== "matched");
    if (query && !rows && !waitingForConn && state && state.status !== "ok") {
      errored.push({ cid: item.cid, widget: item.widget, query, state });
    } else {
      healthy.push(item);
    }
  }

  const minTileWidth = Math.ceil((healthy.length <= 2 ? 124 : 96) * Math.min(scale, 1.3));
  const fitsSideBySide = healthy.length <= 3 && (healthy.length * minTileWidth + Math.max(0, healthy.length - 1) * gap) <= innerWidth;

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
          styles.statTile,
          {
            backgroundColor: c.surface,
            borderRadius: radius.md,
            flex: fitsSideBySide ? 1 : undefined,
            minWidth: fitsSideBySide ? 0 : ownWidth,
          },
        ]}
      >
        <View style={styles.statLabelRow}>
          {showDot ? (
            <View style={styles.statDotWrap}>
              <StatusDot tone={toneOf(widget.tone)} size={6} />
            </View>
          ) : null}
          <Text variant="caption" tone="muted" numberOfLines={2} style={styles.flexShrink}>
            {widget.label}
          </Text>
        </View>
        <Text
          variant="empty"
          weight="semibold"
          tabular
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.75}
          style={{ color: waitingForConn ? c.muted : ink }}
        >
          {formattedVal}
          {!waitingForConn && widget.unit ? (
            <Text variant="caption" tone="muted" weight="medium"> {widget.unit}</Text>
          ) : null}
        </Text>
        {snapshotLabel ? (
          <Text variant="caption" tone="subtle" numberOfLines={1}>
            {snapshotLabel}
          </Text>
        ) : null}
      </View>
    );
  };

  const healthyNode = healthy.length === 0 ? null : fitsSideBySide ? (
    <View style={[styles.statRow, { gap }]}>
      {healthy.map(renderTile)}
    </View>
  ) : (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={[styles.statScroll, { gap }]}
    >
      {healthy.map(renderTile)}
    </ScrollView>
  );

  if (errored.length === 0) return healthyNode;

  return (
    <View style={styles.smallGap}>
      {healthyNode}
      {errored.map(({ cid, widget, query, state }) => (
        <PartErrorCard key={cid} host={host} state={state} queryId={query} componentId={cid} noun={widget.label} />
      ))}
    </View>
  );
}

function PartList({
  host,
  ids,
  depth = 0,
  gap = space.md,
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

/** Flat section separated by space and a quiet heading — never wraps children in a second card. */
function SectionContainer({ host, component, depth }: { host: MobileAppHost; component: AppSectionComponent; depth: number }) {
  const c = useThemeColors();
  const [collapsed, setCollapsed] = useState(Boolean(component.collapsed));

  return (
    <View style={styles.sectionBlock}>
      {component.title || component.collapsible ? (
        <Pressable
          disabled={!component.collapsible}
          accessibilityRole={component.collapsible ? "button" : undefined}
          accessibilityState={component.collapsible ? { expanded: !collapsed } : undefined}
          onPress={() => component.collapsible && setCollapsed((prev) => !prev)}
          style={styles.spread}
        >
          <View style={styles.flex1}>
            {component.title ? <Text variant="row" weight="semibold">{component.title}</Text> : null}
            {component.description ? <Text variant="meta" tone="muted">{component.description}</Text> : null}
          </View>
          {component.collapsible ? (
            <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={16} color={c.subtle} />
          ) : null}
        </Pressable>
      ) : null}

      {!collapsed ? (
        <PartList host={host} ids={component.children} depth={depth + 1} gap={space.md} />
      ) : null}
    </View>
  );
}

function TabsContainer({ host, component, depth }: { host: MobileAppHost; component: AppTabsComponent; depth: number }) {
  const [activeId, setActiveId] = useState(component.tabs[0]?.id ?? "");
  const currentTab = component.tabs.find((t) => t.id === activeId) ?? component.tabs[0];

  return (
    <View style={styles.sectionBlock}>
      {component.label ? <Text variant="meta" weight="medium" tone="muted">{component.label}</Text> : null}
      <FilterStrip
        scrollable
        options={component.tabs.map((tab) => ({
          value: tab.id,
          label: tab.icon ? `${tab.icon} ${tab.label}` : tab.label,
        }))}
        value={currentTab?.id ?? ""}
        onChange={setActiveId}
        style={styles.noPad}
      />
      {currentTab ? (
        currentTab.children.length === 0 ? (
          <Text variant="meta" tone="muted">Nothing on this tab yet.</Text>
        ) : (
          <PartList host={host} ids={currentTab.children} depth={depth + 1} gap={space.md} />
        )
      ) : null}
    </View>
  );
}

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
    <View style={styles.sectionBlock}>
      {component.columns.map((col) => (
        <PartList key={col.id} host={host} ids={col.children} depth={depth + 1} gap={space.md} />
      ))}
    </View>
  );
}

function DialogContainer({ host, component, depth }: { host: MobileAppHost; component: AppDialogComponent; depth: number }) {
  const [open, setOpen] = useState(false);
  const tone = component.triggerTone === "danger" ? "danger" : component.triggerTone === "accent" ? "primary" : "secondary";

  return (
    <View style={styles.selfStart}>
      <Button tone={tone} label={component.triggerLabel ?? component.title} onPress={() => setOpen(true)} />
      <Sheet open={open} onClose={() => setOpen(false)} title={component.title} scrollable>
        {component.description ? <Text variant="meta" tone="muted">{component.description}</Text> : null}
        <View style={styles.sectionBlock}>
          {component.children.map((childId) => (
            <PartNode key={childId} host={host} cid={childId} depth={depth + 1} />
          ))}
        </View>
      </Sheet>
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
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = (typed: string) => { if (typed !== value) onCommit(typed); };
  return (
    <Field
      value={text}
      onChangeText={setText}
      onSubmitEditing={(e) => commit(e.nativeEvent.text)}
      onBlur={() => commit(text)}
      placeholder={placeholder}
      keyboardType={keyboardType}
      multiline={multiline}
      autoCapitalize="none"
      autoCorrect={false}
      returnKeyType={multiline ? "default" : "search"}
      accessibilityLabel={label}
    />
  );
}

function rowLabel(row: StudioRow, field: string | undefined, fallback: string) {
  const value = field ? readField(row, field) : undefined;
  return value === undefined || value === null || value === "" ? fallback : displayValue(value);
}

function RecordWidgetView({ host, cid, widget }: { host: MobileAppHost; cid: ComponentId; widget: StudioRecordWidget }) {
  const c = useThemeColors();
  const [pick, setPick] = useState(0);
  const [open, setOpen] = useState<number>();
  const state = widget.query ? host.pageData?.sources[widget.query] : undefined;
  const rows = sourceRows(state);

  if (!rows) return <SourceNotice host={host} cid={cid} query={widget.query} noun={widget.label} />;
  if (rows.length === 0) return <Text variant="meta" tone="muted">Nothing to show.</Text>;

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
        <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md }]}>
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
              <View key={index} style={styles.tightGap}>
                {header ? (
                  <Text variant="meta" weight="semibold" tone="accent" style={index ? styles.daySpacer : undefined}>
                    {header}
                  </Text>
                ) : null}
                <Pressable disabled={!onPress} onPress={onPress} style={styles.timelineRow}>
                  <View style={styles.dotTop}>
                    <StatusDot tone="accent" size={7} />
                  </View>
                  <View style={styles.flex1}>
                    <Text variant="body" weight={onPress ? "semibold" : "regular"} tone={onPress ? "accent" : "default"}>
                      {rowLabel(row, widget.labelField, `Entry ${index + 1}`)}
                    </Text>
                    <Text variant="caption" tone="muted">
                      {when}{present(category) ? ` · ${displayValue(category)}` : ""}
                    </Text>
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
        <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md }]}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.hScrollRow}>
            {rows.map((row, index) => (
              <AppOptionPill
                key={index}
                label={rowLabel(row, widget.labelField, `Tab ${index + 1}`)}
                selected={index === pick}
                onPress={() => setPick(index)}
              />
            ))}
          </ScrollView>
          {present(headline) ? <Text variant="row" weight="semibold">{displayValue(headline)}</Text> : null}
          {widget.categoryField ? (
            <View style={styles.selfStart}>
              <InlineValue host={host} value={readField(current, widget.categoryField)} format="badge" />
            </View>
          ) : null}
          {fields(current).map(([key, value]) => (
            <KeyValue key={key} label={humanizeValue(key)}><InlineValue host={host} value={value} /></KeyValue>
          ))}
          {link ? (
            <View style={styles.selfStart}>
              <LinkButton host={host} link={link} label="Open" row={current} size="sm" />
            </View>
          ) : null}
        </View>
      );
    }
    case "accordion":
      return (
        <View style={[styles.hairlineList, { borderTopColor: c.line }]}>
          {rows.map((row, index) => {
            const expanded = open === index;
            const summary = widget.valueField ? readField(row, widget.valueField) : undefined;
            const badge = widget.categoryField ? readField(row, widget.categoryField) : undefined;
            return (
              <View key={index} style={[styles.accordionItem, { borderBottomColor: c.line }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded }}
                  onPress={() => setOpen(expanded ? undefined : index)}
                  style={styles.spread}
                >
                  <View style={styles.flex1}>
                    <Text variant="body" weight="medium">{rowLabel(row, widget.labelField, `Item ${index + 1}`)}</Text>
                    {present(summary) ? (
                      <Text variant="meta" tone="muted" numberOfLines={expanded ? undefined : 1}>
                        {displayValue(summary)}
                      </Text>
                    ) : null}
                  </View>
                  {present(badge) ? <AppBadge label={displayValue(badge, "badge")} tone={badgeToneFor(badge)} /> : null}
                  <Icon name={expanded ? "chevron-down" : "chevron-right"} size={15} color={c.subtle} />
                </Pressable>
                {expanded ? (
                  <View style={styles.accordionBody}>
                    {fields(row).map(([key, value]) => (
                      <KeyValue key={key} label={humanizeValue(key)}><InlineValue host={host} value={value} /></KeyValue>
                    ))}
                    {link ? (
                      <View style={styles.selfStart}>
                        <LinkButton host={host} link={link} label="Open" row={row} size="sm" />
                      </View>
                    ) : null}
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
        <View style={styles.wrapRow}>
          {[...tags.entries()].map(([lbl, { count, row }]) => (
            <AppOptionPill
              key={lbl}
              label={count ? `${lbl} · ${formatNumber(count)}` : lbl}
              onPress={follow(row)}
            />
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
        <View style={styles.smallGap}>
          {rows.length > 1 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.hScrollRow}>
              {rows.map((row, index) => (
                <AppOptionPill
                  key={index}
                  label={rowLabel(row, widget.labelField, `Record ${index + 1}`)}
                  selected={index === pick}
                  onPress={() => setPick(index)}
                />
              ))}
            </ScrollView>
          ) : null}
          {present(language) ? <AppBadge label={displayValue(language)} /> : null}
          <ScrollView
            horizontal
            style={[styles.codeSurface, { backgroundColor: c.code, borderRadius: radius.sm }]}
            contentContainerStyle={styles.codePad}
          >
            <Text selectable variant="caption" mono>
              {text.slice(0, 20_000) || "(empty)"}
            </Text>
          </ScrollView>
        </View>
      );
    }
  }
}

function WidgetPart({ host, cid, widget }: { host: MobileAppHost; cid: ComponentId; widget: StudioWidgetComponent }) {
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
      <View style={styles.smallGap}>
        <Text variant="row" weight="semibold">{widget.label}</Text>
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
        <View style={[styles.surface, styles.spread, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
          <Text variant="body" weight="medium">{widget.label}</Text>
          <Switch
            accessibilityLabel={widget.label}
            value={value === true}
            onValueChange={(on) => set(on ? true : undefined)}
            thumbColor={value === true ? c.ok : c.subtle}
            trackColor={{ false: c.canvas, true: c.okSoft }}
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
        <View style={styles.fieldGap}>
          <Text variant="meta" weight="medium" tone="muted">{widget.label}</Text>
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
        <View style={styles.fieldGap}>
          <Text variant="meta" weight="medium" tone="muted">{widget.label}</Text>
          <View style={styles.inlineRow}>
            <View style={styles.flex1}>
              <DraftInput label={`${widget.label} from`} value={typeof values?.start === "string" ? values.start : ""} placeholder="From YYYY-MM-DD" onCommit={(text) => commit("start", text)} />
            </View>
            <Text variant="meta" tone="muted">to</Text>
            <View style={styles.flex1}>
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
        <View style={styles.fieldGap}>
          <View style={styles.spread}>
            <Text variant="meta" weight="medium" tone="muted">{widget.label}</Text>
            {range ? <Text variant="caption" tone="subtle">{range}</Text> : null}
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
        <View style={styles.fieldGap}>
          <Text variant="meta" weight="medium" tone="muted">{widget.label}</Text>
          <View style={styles.inlineRow}>
            {Array.from({ length: max }, (_, idx) => idx + 1).map((n) => (
              <Pressable key={n} accessibilityRole="button" accessibilityLabel={`${n} of ${max}`} hitSlop={4} onPress={() => set(n === current ? undefined : n)}>
                <Text variant="empty" style={{ color: n <= current ? c.warn : c.lineStrong }}>★</Text>
              </Pressable>
            ))}
            <Text variant="meta" tone="muted">{current ? `${current} of ${max}` : "Any"}</Text>
          </View>
        </View>
      );
    }
    case "select":
    case "radio":
    case "segmented":
    case "multiselect": {
      if (notice) {
        return (
          <View style={styles.fieldGap}>
            <Text variant="meta" weight="medium" tone="muted">{widget.label}</Text>
            {notice}
          </View>
        );
      }
      const options = studioWidgetOptions(widget, rows ?? []);
      const multi = widget.kind === "multiselect";
      const list = Array.isArray(value) ? value : [];
      return (
        <View style={styles.fieldGap}>
          <Text variant="meta" weight="medium" tone="muted">{widget.label}</Text>
          {options.length === 0 ? (
            <Text variant="meta" tone="muted">No choices.</Text>
          ) : (
            <View style={styles.wrapRow}>
              {options.map((opt) => {
                const selected = multi
                  ? list.some((entry) => String(entry) === String(opt.value))
                  : value !== undefined && value !== null && !Array.isArray(value) && String(value) === String(opt.value);
                return (
                  <AppOptionPill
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
        return <Text variant="row" weight="semibold" style={{ color: toneColor(c, widget.tone) }}>{text}</Text>;
      }
      if (widget.kind === "markdown") return text.trim() ? <MarkdownText text={text} /> : null;
      if (widget.kind === "badge") return <AppBadge label={text || "—"} tone={toneOf(widget.tone)} />;
      return <AppNotice tone={toneOf(widget.tone ?? "accent")} title={widget.label} body={text} />;
    }
    case "divider":
      return (
        <View style={{ paddingVertical: Math.round((widget.height ?? 8) / 2) }}>
          <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: c.line }} />
        </View>
      );
    case "spacer":
      return <View style={{ height: widget.height ?? 20 }} />;
    case "button": {
      const tone = widget.tone === "danger" ? "danger" : widget.tone === "accent" ? "primary" : "secondary";
      if (widget.action === "refresh") {
        return (
          <View style={styles.selfStart}>
            <Button tone={tone} icon="refresh" label={widget.label} loading={host.loading} disabled={host.offline} onPress={host.refresh} />
          </View>
        );
      }
      if (widget.action === "reset") {
        const active = Object.keys(host.entry.state.inputs ?? {}).length > 0;
        return (
          <View style={styles.selfStart}>
            <Button tone={tone} label={widget.label} disabled={!active} onPress={host.reset} />
          </View>
        );
      }
      if (widget.action === "tool") {
        const declared = widget.actionId ? host.doc.actions?.[widget.actionId] : widget.toolAction;
        const actionKey = appActionId({ kind: "button", componentId: cid, component: widget });
        return (
          <View style={styles.selfStart}>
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
      return widget.link ? (
        <View style={styles.selfStart}>
          <LinkButton host={host} link={widget.link} label={widget.label} tone={tone} />
        </View>
      ) : (
        <View style={styles.selfStart}>
          <Button label={widget.label} disabled onPress={() => undefined} />
        </View>
      );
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
        <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md }]}>
          <View style={styles.spread}>
            <Text variant="body" weight="medium">{widget.label}</Text>
            <Text variant="meta" tone="muted" tabular>
              {n === undefined ? "—" : formatNumber(n)} / {formatNumber(max)}{widget.unit ? ` ${widget.unit}` : ""}
            </Text>
          </View>
          <View accessibilityRole="progressbar" style={[styles.progressTrack, { backgroundColor: c.canvas, borderRadius: radius.full }]}>
            <View style={{ width: `${percent}%`, height: "100%", borderRadius: radius.full, backgroundColor: toneColor(c, widget.tone ?? "accent") }} />
          </View>
          {snapshotLabel ? <Text variant="caption" tone="subtle">{snapshotLabel}</Text> : null}
        </View>
      );
    }
    case "list":
    case "cards":
    case "kanban": {
      if (notice) {
        return (
          <View style={styles.fieldGap}>
            <Text variant="row" weight="semibold">{widget.label}</Text>
            {notice}
          </View>
        );
      }
      const items = (rows ?? []).map((row, idx) => ({
        row,
        idx,
        label: rowLabel(row, widget.labelField, `Item ${idx + 1}`),
        value: widget.valueField ? readField(row, widget.valueField) : undefined,
        category: widget.categoryField ? readField(row, widget.categoryField) : undefined,
      }));
      const renderItem = (entry: (typeof items)[number], flat = false) => {
        const onPress = link ? () => host.follow(link, entry.row) : undefined;
        return (
          <Pressable
            key={entry.idx}
            disabled={!onPress}
            unstable_pressDelay={0}
            onPress={onPress}
            style={({ pressed }) => [
              flat ? styles.flatListRow : styles.cardItem,
              flat
                ? { borderBottomColor: c.line, backgroundColor: pressed ? c.press : "transparent" }
                : { backgroundColor: pressed ? c.press : c.surface, borderRadius: radius.md },
            ]}
          >
            <View style={styles.spread}>
              <Text variant="body" weight="medium" numberOfLines={2} style={styles.flex1}>
                {entry.label}
              </Text>
              {widget.kind !== "kanban" && present(entry.category) ? (
                <AppBadge label={displayValue(entry.category, "badge")} tone={badgeToneFor(entry.category)} />
              ) : null}
              {onPress ? <Icon name="chevron-right" size={15} color={c.subtle} /> : null}
            </View>
            {present(entry.value) ? (
              <Text variant="meta" tone="muted" numberOfLines={3}>
                {displayValue(entry.value)}
              </Text>
            ) : null}
          </Pressable>
        );
      };
      if (items.length === 0) {
        return (
          <View style={styles.smallGap}>
            <Text variant="row" weight="semibold">{widget.label}</Text>
            <Text variant="meta" tone="muted">{widget.emptyText ?? "Nothing to show right now."}</Text>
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
          <View style={styles.smallGap}>
            <Text variant="row" weight="semibold">{widget.label}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.kanbanScroll}>
              {[...lanes.entries()].map(([lane, entries]) => (
                <View key={lane} style={[styles.kanbanLane, { backgroundColor: c.surface, borderRadius: radius.md }]}>
                  <View style={styles.spread}>
                    <Text variant="meta" weight="semibold">{lane}</Text>
                    <Text variant="caption" tone="subtle" tabular>{entries.length}</Text>
                  </View>
                  {entries.map((entry) => renderItem(entry, true))}
                </View>
              ))}
            </ScrollView>
          </View>
        );
      }
      return (
        <View style={styles.smallGap}>
          <Text variant="row" weight="semibold">{widget.label}</Text>
          {widget.kind === "list" ? (
            <View style={[styles.hairlineList, { borderTopColor: c.line }]}>
              {items.map((entry) => renderItem(entry, true))}
            </View>
          ) : (
            <View style={styles.smallGap}>
              {items.map((entry) => renderItem(entry, false))}
            </View>
          )}
        </View>
      );
    }
  }
}

function CustomPart({ host, cid, instance }: { host: MobileAppHost; cid: ComponentId; instance: StudioCustomComponent }) {
  const c = useThemeColors();
  const definition = host.doc.definitions?.[instance.definitionId];
  if (!definition) return <Text variant="meta" tone="muted">Part definition is missing.</Text>;
  const state = instance.query ? host.pageData?.sources[instance.query] : undefined;
  const rows = sourceRows(state);
  if (instance.query && !rows) return <SourceNotice host={host} cid={cid} query={instance.query} noun={definition.name.toLowerCase()} />;
  const props = resolveStudioProps(definition, instance, rows?.[0]);
  const horizontal = definition.layout !== "stack";
  const grid = definition.layout === "grid" ? { minWidth: "44%" as const, flexGrow: 1 } : horizontal ? { flexShrink: 1 } : {};
  return (
    <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md, flexDirection: horizontal ? "row" : "column", flexWrap: horizontal ? "wrap" : "nowrap" }]}>
      {definition.parts.map((part, idx) => {
        const raw = part.prop ? props[part.prop] : undefined;
        const text = raw === undefined || raw === null ? part.label ?? "" : displayValue(raw);
        switch (part.kind) {
          case "heading":
            return <Text key={idx} variant="row" weight="semibold" style={[grid, { color: toneColor(c, part.tone) }]}>{text}</Text>;
          case "text":
            return <Text key={idx} variant="body" style={grid}>{text}</Text>;
          case "badge":
            return <View key={idx} style={grid}><AppBadge label={text || "—"} tone={toneOf(part.tone)} /></View>;
          case "stat":
            return (
              <View key={idx} style={[styles.tightGap, grid]}>
                {part.label ? <Text variant="caption" tone="muted">{part.label}</Text> : null}
                <Text variant="empty" weight="semibold" tabular style={{ color: toneColor(c, part.tone) }}>
                  {typeof raw === "number" ? formatNumber(raw) : (raw === undefined || raw === null ? "—" : displayValue(raw))}
                </Text>
              </View>
            );
          case "progress": {
            const n = toNumber(raw) ?? 0;
            const max = part.max ?? 100;
            return (
              <View key={idx} style={[styles.tightGap, { minWidth: 120 }, grid]}>
                <Text variant="caption" tone="muted" tabular>
                  {part.label ? `${part.label} · ` : ""}{formatNumber(n)} / {formatNumber(max)}
                </Text>
                <View style={[styles.progressTrack, { backgroundColor: c.canvas, borderRadius: radius.full }]}>
                  <View style={{ width: `${Math.max(0, Math.min(100, (n / max) * 100))}%`, height: "100%", borderRadius: radius.full, backgroundColor: toneColor(c, part.tone ?? "accent") }} />
                </View>
              </View>
            );
          }
          case "alert":
            return (
              <View key={idx} style={styles.fullWidth}>
                <AppNotice tone={toneOf(part.tone ?? "accent")} title={part.label ?? text} body={part.label ? text : undefined} />
              </View>
            );
          case "divider":
            return <View key={idx} style={{ height: StyleSheet.hairlineWidth, width: "100%", backgroundColor: c.line }} />;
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
  const c = useThemeColors();
  const state = component.query ? host.pageData?.sources[component.query] : undefined;

  const parsedBase = state?.data ? AutomationUiSpecSchema.safeParse(state.data) : null;
  const baseSpec = parsedBase?.success ? parsedBase.data : null;
  const filtered = baseSpec ? filterBlocksSpecForDeclaredActions(baseSpec, host.doc.actions) : null;
  const activeSpec = filtered?.spec ?? null;

  if (!activeSpec) {
    if (!state) {
      return host.loading ? (
        <View style={styles.loadingPad}><ActivityIndicator color={c.subtle} /></View>
      ) : (
        <Text variant="meta" tone="muted">{component.emptyText ?? "Nothing to show yet."}</Text>
      );
    }
    if (state.status !== "ok") {
      const hasPendingConn = Boolean(host.pageData?.connections.some((conn) => conn.state !== "matched"));
      if (state.errorKind === "not_signed_in" && hasPendingConn) {
        return null;
      }
      return <PartErrorCard host={host} state={state} {...(component.query ? { queryId: component.query } : {})} componentId={cid} noun={component.title ?? "live page"} />;
    }
    return <Text variant="meta" tone="muted">{component.emptyText ?? "Nothing to show yet."}</Text>;
  }

  const blockParams: Record<string, unknown> = { ...host.params, ...(host.inputs(cid) ?? {}) };

  return (
    <View style={styles.smallGap}>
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
        <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md }]}>
          <Text variant="body">{LEGACY_BLOCKS_BUTTONS_NOTICE}</Text>
          <View style={styles.selfStart}>
            <Button
              size="sm"
              tone="secondary"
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
  const pendingConnections: NonNullable<typeof host.pageData>["connections"] = [];
  const seenSlots = new Set<string>();
  for (const conn of host.pageData?.connections ?? []) {
    if (conn.state === "matched" || seenSlots.has(conn.slot)) continue;
    seenSlots.add(conn.slot);
    pendingConnections.push(conn);
  }

  const visibleIds = page.components.filter((cid, idx) => {
    if (idx !== 0) return true;
    const comp = host.doc.components[cid];
    if (comp?.type === "widget" && comp.kind === "heading" && !comp.valueField) {
      return comp.text.trim().toLowerCase() !== host.doc.name.trim().toLowerCase();
    }
    return true;
  });

  return (
    <View style={styles.sectionBlock}>
      {pendingConnections.map((conn) => (
        <ConnectionPromptCard
          key={conn.slot}
          match={conn}
          offline={host.offline}
          onBind={host.bindSlot}
          onRefresh={host.refresh}
        />
      ))}
      <PartList host={host} ids={visibleIds} gap={space.md} />
    </View>
  );
}

const styles = StyleSheet.create({
  sectionBlock: {
    gap: space.md,
  },
  smallGap: {
    gap: space.sm,
  },
  fieldGap: {
    gap: space.xs,
  },
  tightGap: {
    gap: space.xxs,
  },
  surface: {
    padding: space.gutter,
    gap: space.md,
  },
  spread: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  inlineRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  wrapRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
  },
  hScrollRow: {
    gap: space.xs,
  },
  flex1: {
    flex: 1,
    minWidth: 0,
  },
  flexShrink: {
    flexShrink: 1,
  },
  selfStart: {
    alignSelf: "flex-start",
  },
  fullWidth: {
    width: "100%",
  },
  noPad: {
    paddingHorizontal: 0,
  },
  underline: {
    textDecorationLine: "underline",
  },
  kvRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.sm,
  },
  kvLabel: {
    width: 104,
    flexShrink: 0,
  },
  kvValue: {
    flex: 1,
    alignItems: "flex-start",
    minWidth: 0,
  },
  statRow: {
    flexDirection: "row",
    alignItems: "stretch",
  },
  statScroll: {
    paddingRight: space.xxs,
    alignItems: "stretch",
  },
  statTile: {
    paddingHorizontal: space.md,
    paddingVertical: 10,
    gap: space.xxs,
    justifyContent: "space-between",
  },
  statLabelRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 5,
    minWidth: 0,
  },
  statDotWrap: {
    marginTop: 5,
  },
  daySpacer: {
    marginTop: space.xs,
  },
  timelineRow: {
    flexDirection: "row",
    gap: space.sm,
    alignItems: "flex-start",
  },
  dotTop: {
    paddingTop: 7,
  },
  hairlineList: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  accordionItem: {
    paddingVertical: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: space.sm,
  },
  accordionBody: {
    gap: space.xs,
    paddingTop: space.xs,
  },
  codeSurface: {
    maxWidth: "100%",
  },
  codePad: {
    padding: space.md,
  },
  progressTrack: {
    height: 7,
    overflow: "hidden",
  },
  flatListRow: {
    paddingVertical: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: space.xxs,
  },
  cardItem: {
    padding: space.md,
    gap: space.xxs,
  },
  kanbanScroll: {
    gap: space.sm,
  },
  kanbanLane: {
    width: 248,
    padding: space.md,
    gap: space.sm,
  },
  loadingPad: {
    padding: space.gutter,
    alignItems: "center",
  },
});
