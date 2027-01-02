import { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import {
  appActionId, isRowButtonVisible, isRowSelectable, renderConfirmText, rowIdOf,
  type ComponentId, type StudioColumn, type StudioRow, type StudioTableComponent,
} from "@helm/protocol";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Button, Field, Icon, Row, Sheet, Text } from "../kit";
import { AppBadge } from "./AppPrimitives";
import { PartErrorCard } from "./PartErrorCard";
import {
  badgeToneFor, connectionForSlot, displayValue, pageHasSearchControl, present, primaryRowLabel,
  readTableCell, searchA11yLabel, searchPlaceholder, sourceRows, type MobileAppHost,
} from "./types";

function rangeSummary(
  rowCount: number,
  page: number,
  pageSize: number,
  total?: number,
  scanned?: number,
  hasMore?: boolean,
): string {
  if (rowCount === 0) return total === 0 ? "0 items" : "";
  const start = (page - 1) * pageSize + 1;
  const end = start + rowCount - 1;
  if (total !== undefined) return `${start}–${Math.min(end, total)} of ${total.toLocaleString()}`;
  if (scanned !== undefined) return `Showing ${rowCount} · looked at ${scanned.toLocaleString()}`;
  return hasMore || page > 1 ? `${start}–${end}${hasMore ? "+" : ""}` : `${rowCount} ${rowCount === 1 ? "item" : "items"}`;
}

/**
 * Flat mobile table rendered as hairline-separated rows on the canvas:
 * - Each row leads with its primary title, status badge, compact two-column details, and chevron.
 * - Strictly constrained to phone width so the page never jumps or scrolls sideways.
 * - Slow reloads keep existing rows visible while showing a quiet top updating line.
 */
export function TablePart({
  host,
  cid,
  component,
}: {
  host: MobileAppHost;
  cid: ComponentId;
  component: StudioTableComponent;
}) {
  const c = useThemeColors();
  const [quickFind, setQuickFind] = useState("");
  const [sortOpen, setSortOpen] = useState(false);
  const query = component.query;
  const sources = host.pageData?.sources ?? {};
  const state = query ? sources[query] : undefined;
  const rows = sourceRows(state);
  const queryDef = query ? host.doc.queries[query] : undefined;
  const connSlot = queryDef && "connection" in queryDef ? queryDef.connection : undefined;
  const connMatch = connectionForSlot(host.pageData?.connections, connSlot);
  const sort = query
    ? host.entry.state.sorts?.[query] ?? (queryDef?.kind === "list" ? queryDef.sort : undefined)
    : undefined;
  const sortable = component.columns.filter((col) => col.sortable && !col.from);
  const selected = host.selected(cid);
  const page = state?.page ?? host.entry.state.pages?.[query!] ?? 1;
  const pageSize = state?.pageSize ?? (queryDef?.kind === "list" ? queryDef.pageSize ?? 25 : 25);
  const hasPageSearch = useMemo(
    () => pageHasSearchControl(host.doc, host.entry.pageId),
    [host.doc, host.entry.pageId],
  );
  const waitingForConnection = Boolean(connMatch && connMatch.state !== "matched");

  const columnsLayout = useMemo(() => {
    const badgeCol =
      component.columns.find((col) => col.format === "badge" && /status|state/i.test(`${col.field} ${col.label}`))
      ?? component.columns.find((col) => col.format === "badge");
    const nonBadge = component.columns.filter((col) => col !== badgeCol);
    const primary = nonBadge[0] ?? component.columns[0];
    const secondary = nonBadge[1];
    const details = nonBadge.slice(2, 6);
    return { primary, secondary, badgeCol, details };
  }, [component.columns]);

  const visibleRows = useMemo(() => {
    if (!rows) return undefined;
    const needle = quickFind.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter((row) =>
      component.columns.some((col) => {
        const val = readTableCell(host.doc, col, row, sources);
        return present(val) && String(val).toLowerCase().includes(needle);
      }),
    );
  }, [component.columns, host.doc, quickFind, rows, sources]);

  const countLine = rows
    ? rangeSummary(rows.length, page, pageSize, state?.total, state?.scanned, state?.hasMore)
    : "";

  const noun = component.title?.trim() || "list";

  function openBatchAction() {
    const action = component.batchAction;
    if (!action || selected.length === 0) return;
    const idList = selected.map(String);
    const firstRow = rows?.find((r) => {
      const rid = rowIdOf(component, r);
      return rid !== undefined && String(rid) === idList[0];
    });
    const targetLabel =
      idList.length === 1 && firstRow
        ? primaryRowLabel(host.doc, component, firstRow, sources)
        : `${idList.length} selected items`;
    const recordRow = action.record ? sourceRows(sources[action.record])?.[0] : undefined;
    const actionKey = appActionId({ kind: "batch", componentId: cid, batchAction: action });
    if (!actionKey) return;
    host.runAction({
      actionKey,
      label: action.label,
      tone: action.tone,
      componentId: cid,
      rowIds: idList,
      targetLabel,
      confirm: {
        title: renderConfirmText(action.confirm.title, { count: idList.length, record: recordRow }),
        message: action.confirm.message
          ? renderConfirmText(action.confirm.message, { count: idList.length, record: recordRow })
          : undefined,
        confirmLabel: action.confirm.confirmLabel
          ? renderConfirmText(action.confirm.confirmLabel, { count: idList.length, record: recordRow })
          : undefined,
      },
      onDone: () => host.clearSelected(cid),
    });
  }

  function renderCellInline(col: StudioColumn, row: StudioRow, emphasis: "title" | "sub" | "meta") {
    const raw = readTableCell(host.doc, col, row, sources);
    const text = displayValue(raw, col.format, {
      field: col.field,
      label: col.label,
      ...(col.currency ? { columnCurrency: col.currency } : {}),
      ...(state?.currency ? { currency: state.currency } : {}),
      row,
    });
    const muted = text === "—";
    if (emphasis === "title") {
      return (
        <Text
          variant="row"
          weight="semibold"
          tone={muted ? "muted" : "default"}
          mono={col.format === "mono"}
          numberOfLines={2}
        >
          {text}
        </Text>
      );
    }
    if (emphasis === "sub") {
      return (
        <Text variant="body" tone={muted ? "muted" : "default"} numberOfLines={2}>
          {text}
        </Text>
      );
    }
    return (
      <Text
        variant="meta"
        tone={muted ? "muted" : "default"}
        mono={col.format === "mono"}
        tabular={col.format === "number" || col.format === "date" || col.format === "datetime"}
        numberOfLines={2}
      >
        {text}
      </Text>
    );
  }

  return (
    <View style={styles.root}>
      {component.title || countLine || (sortable.length > 0 && query) ? (
        <View style={styles.headerRow}>
          {component.title ? (
            <Text variant="row" weight="semibold" numberOfLines={1} style={styles.titleText}>
              {component.title}
            </Text>
          ) : (
            <View style={styles.flex1} />
          )}
          <View style={styles.headerRight}>
            {countLine ? (
              <Text variant="caption" tone="subtle" weight="medium" tabular>
                {countLine}
              </Text>
            ) : null}
            {sortable.length > 0 && query ? (
              <Button
                size="sm"
                tone={sort ? "secondary" : "ghost"}
                disabled={host.offline}
                label={sort ? `Sort: ${sortable.find((col) => col.field === sort.field)?.label ?? sort.field} ${sort.dir === "asc" ? "↑" : "↓"}` : "Sort"}
                accessibilityLabel="Sort list"
                onPress={() => setSortOpen(true)}
              />
            ) : null}
          </View>
        </View>
      ) : null}

      {!hasPageSearch && rows && rows.length > 6 ? (
        <Field
          value={quickFind}
          onChangeText={setQuickFind}
          placeholder={searchPlaceholder(noun)}
          accessibilityLabel={searchA11yLabel(noun)}
          autoCapitalize="none"
          autoCorrect={false}
          leading={<Icon name="search" size={16} color={c.subtle} />}
          onClear={() => setQuickFind("")}
        />
      ) : null}

      {sortable.length > 0 && query ? (
        <Sheet open={sortOpen} onClose={() => setSortOpen(false)} title="Sort by">
          <View>
            {sortable.map((col) => {
              const active = sort?.field === col.field;
              return (
                <Row
                  key={col.id ?? col.field}
                  inset={false}
                  title={col.label}
                  value={active ? (sort?.dir === "asc" ? "A–Z ↑" : "Z–A ↓") : undefined}
                  trailing={active ? <Icon name="check" size={16} color={c.accent} /> : undefined}
                  onPress={() => {
                    host.setSort(query, col.field);
                    setSortOpen(false);
                  }}
                />
              );
            })}
          </View>
        </Sheet>
      ) : null}

      {!waitingForConnection && state && state.status !== "ok" ? (
        <PartErrorCard
          host={host}
          state={state}
          queryId={query}
          componentId={cid}
          noun={noun}
          customErrorText={component.errorText}
          hasLastGood={Boolean(rows && rows.length > 0)}
        />
      ) : null}

      {host.loading && rows && rows.length > 0 ? (
        <View style={styles.updatingRow}>
          <ActivityIndicator size="small" color={c.accent} />
          <Text variant="caption" weight="medium" tone="accent">Updating…</Text>
        </View>
      ) : null}

      {!rows ? (
        host.loading ? (
          <View style={styles.emptyBlock}>
            <ActivityIndicator color={c.subtle} />
            <Text variant="meta" tone="muted">Loading {noun.toLowerCase()}…</Text>
          </View>
        ) : state?.status === "error" || (connMatch && connMatch.state !== "matched") ? null : host.offline ? (
          <View style={styles.emptyBlock}>
            <Text variant="meta" weight="medium">You&apos;re offline</Text>
            <Text variant="meta" tone="muted">Reconnect to load {noun.toLowerCase()}.</Text>
          </View>
        ) : (
          <View style={styles.emptyBlock}>
            <Text variant="meta" weight="medium">No {noun.toLowerCase()} yet</Text>
            <Text variant="meta" tone="muted">{component.emptyText ?? "Nothing to show right now."}</Text>
          </View>
        )
      ) : visibleRows && visibleRows.length === 0 ? (
        <View style={styles.emptyBlock}>
          <Text variant="meta" weight="medium">
            {quickFind ? "No matches on this page" : "Nothing here yet"}
          </Text>
          <Text variant="meta" tone="muted">
            {quickFind ? `Try another search term or clear "${quickFind}".` : (component.emptyText ?? "No rows match your current view.")}
          </Text>
          {quickFind ? (
            <Button size="sm" tone="secondary" label="Clear search" onPress={() => setQuickFind("")} />
          ) : null}
        </View>
      ) : (
        <View style={[styles.listWrap, { borderTopColor: c.line, opacity: host.loading ? 0.58 : 1 }]}>
          {(visibleRows ?? []).map((row, index) => {
            const id = rowIdOf(component, row);
            const selectable = isRowSelectable(component, row);
            const isSelected = id !== undefined && selected.some((v) => String(v) === String(id));
            const badgeRaw = columnsLayout.badgeCol ? readTableCell(host.doc, columnsLayout.badgeCol, row, sources) : undefined;
            const badgeText = present(badgeRaw) ? displayValue(badgeRaw, "badge") : undefined;
            const rowTitle = primaryRowLabel(host.doc, component, row, sources);

            const mainInfo = (
              <View style={styles.mainInfo}>
                <View style={styles.rowTop}>
                  <View style={styles.titleStack}>
                    {columnsLayout.primary ? renderCellInline(columnsLayout.primary, row, "title") : null}
                    {columnsLayout.secondary ? renderCellInline(columnsLayout.secondary, row, "sub") : null}
                  </View>

                  <View style={styles.rowTrailing}>
                    {badgeText ? <AppBadge label={badgeText} tone={badgeToneFor(badgeRaw)} /> : null}
                    {component.rowLink ? <Icon name="chevron-right" size={16} color={c.subtle} /> : null}
                  </View>
                </View>

                {columnsLayout.details.length > 0 ? (
                  <View style={styles.detailGrid}>
                    {columnsLayout.details.map((col, colIdx) => {
                      const val = readTableCell(host.doc, col, row, sources);
                      if (!present(val)) return null;
                      return (
                        <View key={col.id ?? `${col.field}-${colIdx}`} style={styles.detailCell}>
                          <Text variant="caption" tone="subtle" numberOfLines={1}>
                            {col.label}
                          </Text>
                          {renderCellInline(col, row, "meta")}
                        </View>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            );

            const key = id !== undefined ? String(id) : String(index);
            const rowLink = component.rowLink;
            const visibleButtons = (component.rowButtons ?? []).filter((btn) => isRowButtonVisible(btn, row));

            return (
              <View
                key={key}
                style={[
                  styles.rowCard,
                  {
                    borderBottomColor: c.line,
                    backgroundColor: isSelected ? c.accentSoft : "transparent",
                    borderRadius: isSelected ? radius.sm : 0,
                    paddingHorizontal: isSelected ? space.sm : 0,
                  },
                ]}
              >
                <View style={styles.rowBody}>
                  {component.selection ? (
                    <Pressable
                      accessibilityRole="checkbox"
                      accessibilityLabel={`Select ${rowTitle}`}
                      accessibilityState={{ checked: isSelected, disabled: !selectable }}
                      disabled={!selectable || id === undefined}
                      onPress={() => id !== undefined && host.toggleSelected(cid, id)}
                      style={[styles.checkboxHit, { opacity: selectable ? 1 : 0.35 }]}
                    >
                      <View
                        style={[
                          styles.checkboxBox,
                          {
                            borderColor: isSelected ? c.accent : c.lineStrong,
                            backgroundColor: isSelected ? c.accent : "transparent",
                          },
                        ]}
                      >
                        {isSelected ? <Icon name="check" size={12} color={c.accentInk} strokeWidth={2.4} /> : null}
                      </View>
                    </Pressable>
                  ) : null}

                  {rowLink ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Open ${rowTitle}`}
                      unstable_pressDelay={0}
                      onPress={() => host.follow(rowLink, row)}
                      style={({ pressed }) => [
                        styles.rowPress,
                        pressed ? { backgroundColor: c.press, borderRadius: radius.sm } : null,
                      ]}
                    >
                      {mainInfo}
                    </Pressable>
                  ) : (
                    mainInfo
                  )}
                </View>

                {visibleButtons.length > 0 ? (
                  <View style={styles.rowButtons}>
                    {visibleButtons.map((btn, btnIdx) => {
                      if (btn.action) {
                        const act = btn.action;
                        const actionKey = appActionId({ kind: "rowButton", button: btn });
                        return (
                          <Button
                            key={btn.id ?? btnIdx}
                            size="sm"
                            tone={btn.tone === "danger" ? "danger" : "secondary"}
                            label={btn.label}
                            disabled={host.offline || !actionKey}
                            onPress={() => {
                              if (!actionKey) return;
                              host.runAction({
                                actionKey,
                                label: act.label,
                                tone: act.tone ?? btn.tone,
                                componentId: cid,
                                row,
                                targetLabel: rowTitle,
                                confirm: act.confirm,
                              });
                            }}
                          />
                        );
                      }
                      if (btn.link) {
                        const link = btn.link;
                        return (
                          <Button
                            key={btn.id ?? btnIdx}
                            size="sm"
                            tone={btn.tone === "danger" ? "danger" : "secondary"}
                            label={`${btn.label} →`}
                            onPress={() => host.follow(link, row)}
                          />
                        );
                      }
                      return null;
                    })}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}

      {component.batchAction && selected.length > 0 ? (
        <View style={[styles.batchBar, { backgroundColor: c.accentSoft, borderRadius: radius.sm }]}>
          <View style={styles.batchLeft}>
            <Text variant="meta" weight="semibold" tone="accent" tabular>
              {selected.length} chosen
            </Text>
            <Button size="sm" tone="ghost" label="Clear" onPress={() => host.clearSelected(cid)} />
          </View>
          <Button
            size="sm"
            tone={component.batchAction.tone === "danger" ? "danger" : "primary"}
            label={component.batchAction.label}
            disabled={host.offline}
            onPress={openBatchAction}
          />
        </View>
      ) : null}

      {query && state && (page > 1 || state.hasMore) ? (
        <View style={styles.pagerRow}>
          <Button
            size="sm"
            tone="secondary"
            label="‹ Previous"
            disabled={page <= 1 || host.loading || host.offline}
            onPress={() => host.setPage(query, page - 1)}
          />
          <Text variant="caption" tone="muted" tabular>Page {page}</Text>
          <Button
            size="sm"
            tone="secondary"
            label="Next ›"
            disabled={!state.hasMore || host.loading || host.offline}
            onPress={() => host.setPage(query, page + 1)}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: space.sm,
    width: "100%",
    minWidth: 0,
  },
  headerRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.xs,
  },
  titleText: {
    flexShrink: 1,
    minWidth: 0,
  },
  headerRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    flexShrink: 0,
  },
  flex1: {
    flex: 1,
  },
  updatingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  emptyBlock: {
    paddingVertical: space.lg,
    gap: space.xs,
    alignItems: "flex-start",
  },
  listWrap: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  rowCard: {
    paddingVertical: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: space.sm,
    minWidth: 0,
  },
  rowBody: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.xs,
    minWidth: 0,
  },
  rowPress: {
    flex: 1,
    minWidth: 0,
  },
  mainInfo: {
    flex: 1,
    minWidth: 0,
    gap: space.sm,
  },
  rowTop: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.sm,
    minWidth: 0,
  },
  titleStack: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  rowTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    flexShrink: 0,
    maxWidth: "46%",
  },
  detailGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: space.gutter,
    rowGap: space.xs,
    minWidth: 0,
  },
  detailCell: {
    minWidth: "42%",
    flexGrow: 1,
    flexShrink: 1,
    gap: 1,
  },
  checkboxHit: {
    minWidth: 44,
    minHeight: 44,
    marginLeft: -10,
    marginTop: -8,
    alignItems: "center",
    justifyContent: "center",
  },
  checkboxBox: {
    width: 20,
    height: 20,
    borderRadius: 6,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  rowButtons: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.sm,
  },
  batchBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
  },
  batchLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  pagerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingTop: space.xs,
  },
});
