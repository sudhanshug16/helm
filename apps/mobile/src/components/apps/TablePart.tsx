import { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, TextInput, View } from "react-native";
import {
  appActionId, isRowButtonVisible, isRowSelectable, renderConfirmText, rowIdOf,
  type ComponentId, type StudioColumn, type StudioRow, type StudioTableComponent,
} from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { Button, Chip, EmptyState, ModalSheet, monoFont, useUi } from "../ui";
import { CheckIcon, ChevronRightIcon, CloseIcon, SearchIcon } from "../Icons";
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
 * Mobile table rendered as clean touch cards:
 * - Each card leads with its name (primary column + secondary title), state chip, key details, and a right-aligned `›`.
 * - Slow reloads keep old rows visible, softly dimmed, with a hairline indicator at the top.
 * - Row actions work directly on the card; selecting rows pins a clear action bar at the foot.
 * - Never clips text mid-character; handles empty, loading, error, offline, and 300+ row paged lists.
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
  const s = useUi();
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

  // Pick which columns serve as title, subtitle, status badge, and secondary fields on each mobile card.
  // Prefer a status/state badge column over priority or tag badges so the top-right chip reflects record state.
  const layout = useMemo(() => {
    const badgeCol =
      component.columns.find((col) => col.format === "badge" && /status|state/i.test(`${col.field} ${col.label}`))
      ?? component.columns.find((col) => col.format === "badge");
    const nonBadge = component.columns.filter((col) => col !== badgeCol);
    const primary = nonBadge[0] ?? component.columns[0];
    const secondary = nonBadge[1];
    const details = nonBadge.slice(2, 6);
    return { primary, secondary, badgeCol, details };
  }, [component.columns]);

  // Client-side quick filter over currently loaded rows when the page doesn't have a separate Filters part.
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
    if (emphasis === "title") {
      return (
        <Text
          numberOfLines={2}
          style={{
            color: text === "—" ? c.muted : c.text,
            fontSize: 15,
            fontWeight: "800",
            fontFamily: col.format === "mono" ? monoFont : undefined,
          }}
        >
          {text}
        </Text>
      );
    }
    if (emphasis === "sub") {
      return (
        <Text numberOfLines={2} style={{ color: c.text, fontSize: 14, lineHeight: 20 }}>
          {text}
        </Text>
      );
    }
    return (
      <Text
        numberOfLines={2}
        style={{
          color: text === "—" ? c.muted : c.text,
          fontSize: 13,
          lineHeight: 18,
          fontFamily: col.format === "mono" ? monoFont : undefined,
        }}
      >
        {text}
      </Text>
    );
  }

  return (
    <View style={{ gap: 10 }}>
      {/* Section heading + count + quiet Sort button (sheet, never a row of sort chips) */}
      {component.title || countLine || (sortable.length > 0 && query) ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          {component.title ? (
            <Text numberOfLines={1} style={{ color: c.text, fontSize: 16, fontWeight: "800", flexShrink: 1, minWidth: 0 }}>
              {component.title}
            </Text>
          ) : (
            <View style={{ flex: 1 }} />
          )}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {countLine ? <Text style={[s.muted, { fontWeight: "600" }]}>{countLine}</Text> : null}
            {sortable.length > 0 && query ? (
              <Button
                size="sm"
                tone={sort ? "accent" : "ghost"}
                disabled={host.offline}
                label={sort ? `Sort: ${sortable.find((col) => col.field === sort.field)?.label ?? sort.field} ${sort.dir === "asc" ? "↑" : "↓"}` : "Sort"}
                accessibilityLabel="Sort list"
                onPress={() => setSortOpen(true)}
              />
            ) : null}
          </View>
        </View>
      ) : null}

      {/* Inline quick search only when the page has no dedicated search/filter bar */}
      {!hasPageSearch && rows && rows.length > 6 ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: c.panel, borderWidth: 1, borderColor: c.line, borderRadius: 12, paddingHorizontal: 10, minHeight: 44 }}>
          <SearchIcon size={15} color={c.muted} />
          <TextInput
            value={quickFind}
            onChangeText={setQuickFind}
            placeholder={searchPlaceholder(noun)}
            placeholderTextColor={c.muted}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel={searchA11yLabel(noun)}
            style={{ flex: 1, minWidth: 0, minHeight: 44, color: c.text, fontSize: 14, paddingVertical: 6 }}
          />
          {quickFind ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Clear search"
              hitSlop={6}
              onPress={() => setQuickFind("")}
              style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center", marginRight: -10 }}
            >
              <CloseIcon size={14} color={c.muted} />
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* Sort sheet (keeps sort out of chip rows on phone) */}
      {sortable.length > 0 && query ? (
        <ModalSheet visible={sortOpen} onClose={() => setSortOpen(false)} title="Sort by">
          <View style={{ gap: 8 }}>
            {sortable.map((col) => {
              const active = sort?.field === col.field;
              return (
                <Button
                  key={col.id ?? col.field}
                  tone={active ? "primary" : "normal"}
                  label={`${col.label}${active ? (sort?.dir === "asc" ? " (A–Z ↑)" : " (Z–A ↓)") : ""}`}
                  onPress={() => {
                    host.setSort(query, col.field);
                    setSortOpen(false);
                  }}
                />
              );
            })}
          </View>
        </ModalSheet>
      ) : null}

      {/* Source error or cached banner (never hides last-known rows; stays quiet while waiting on top connection prompt) */}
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

      {/* Thin top loading strip while refreshing existing rows */}
      {host.loading && rows && rows.length > 0 ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 4 }}>
          <ActivityIndicator size="small" color={c.accent} />
          <Text style={[s.muted, { color: c.accent, fontWeight: "600" }]}>Updating…</Text>
        </View>
      ) : null}

      {/* Initial loading / empty / card list */}
      {!rows ? (
        host.loading ? (
          <View style={[s.panel, { alignItems: "center", paddingVertical: 24, gap: 8 }]}>
            <ActivityIndicator color={c.accent} />
            <Text style={s.muted}>Loading {noun.toLowerCase()}…</Text>
          </View>
        ) : state?.status === "error" || (connMatch && connMatch.state !== "matched") ? null : host.offline ? (
          <View style={s.panel}>
            <EmptyState title="You're offline" body={`Reconnect to load ${noun.toLowerCase()}.`} />
          </View>
        ) : (
          <View style={s.panel}>
            <EmptyState title={`No ${noun.toLowerCase()} yet`} body={component.emptyText ?? "Nothing to show right now."} />
          </View>
        )
      ) : visibleRows && visibleRows.length === 0 ? (
        <View style={s.panel}>
          <EmptyState
            title={quickFind ? "No matches on this page" : "Nothing here yet"}
            body={quickFind ? `Try another search term or clear "${quickFind}".` : (component.emptyText ?? "No rows match your current view.")}
            action={quickFind ? <Button size="sm" label="Clear search" onPress={() => setQuickFind("")} /> : undefined}
          />
        </View>
      ) : (
        <View style={{ gap: 8, opacity: host.loading ? 0.58 : 1 }}>
          {(visibleRows ?? []).map((row, index) => {
            const id = rowIdOf(component, row);
            const selectable = isRowSelectable(component, row);
            const isSelected = id !== undefined && selected.some((v) => String(v) === String(id));
            const badgeRaw = layout.badgeCol ? readTableCell(host.doc, layout.badgeCol, row, sources) : undefined;
            const badgeText = present(badgeRaw) ? displayValue(badgeRaw, "badge") : undefined;
            const rowTitle = primaryRowLabel(host.doc, component, row, sources);

            const mainInfo = (
              <View style={{ flex: 1, gap: 6, minWidth: 0 }}>
                {/* Header row: primary name + status badge + right-aligned disclosure chevron */}
                <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                  <View style={{ flex: 1, gap: 2, minWidth: 0 }}>
                    {layout.primary ? renderCellInline(layout.primary, row, "title") : null}
                    {layout.secondary ? renderCellInline(layout.secondary, row, "sub") : null}
                  </View>

                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    {badgeText ? <Chip label={badgeText} tone={badgeToneFor(badgeRaw)} selected /> : null}
                    {component.rowLink ? (
                      <ChevronRightIcon size={15} color={c.muted} />
                    ) : null}
                  </View>
                </View>

                {/* Compact two-column key-value grid so 3–4 records fit on a phone screen */}
                {layout.details.length > 0 ? (
                  <View
                    style={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      columnGap: 12,
                      rowGap: 6,
                      paddingTop: 6,
                      borderTopWidth: 1,
                      borderTopColor: c.line + "66",
                    }}
                  >
                    {layout.details.map((col, colIdx) => {
                      const val = readTableCell(host.doc, col, row, sources);
                      if (!present(val)) return null;
                      return (
                        <View
                          key={col.id ?? `${col.field}-${colIdx}`}
                          style={{ minWidth: "42%", flexGrow: 1, flexShrink: 1, gap: 1 }}
                        >
                          <Text numberOfLines={1} style={{ color: c.muted, fontSize: 11, fontWeight: "600" }}>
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
            return (
              <View
                key={key}
                style={[
                  s.panel,
                  {
                    padding: 12,
                    gap: 8,
                    borderRadius: 14,
                    backgroundColor: c.panel,
                    borderColor: isSelected ? c.accent : c.line,
                  },
                ]}
              >
                <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
                  {component.selection ? (
                    <Pressable
                      accessibilityRole="checkbox"
                      accessibilityLabel={`Select ${rowTitle}`}
                      accessibilityState={{ checked: isSelected, disabled: !selectable }}
                      disabled={!selectable || id === undefined}
                      onPress={() => id !== undefined && host.toggleSelected(cid, id)}
                      style={{
                        minWidth: 44,
                        minHeight: 44,
                        marginLeft: -10,
                        marginTop: -8,
                        alignItems: "center",
                        justifyContent: "center",
                        opacity: selectable ? 1 : 0.35,
                      }}
                    >
                      <View
                        style={{
                          width: 22,
                          height: 22,
                          borderRadius: 6,
                          borderWidth: 2,
                          alignItems: "center",
                          justifyContent: "center",
                          borderColor: isSelected ? c.accent : c.line,
                          backgroundColor: isSelected ? c.accent : "transparent",
                        }}
                      >
                        {isSelected ? <CheckIcon size={12} color="#ffffff" /> : null}
                      </View>
                    </Pressable>
                  ) : null}

                  {rowLink ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Open ${rowTitle}`}
                      onPress={() => host.follow(rowLink, row)}
                      style={({ pressed }) => ({ flex: 1, minWidth: 0, opacity: pressed ? 0.72 : 1 })}
                    >
                      {mainInfo}
                    </Pressable>
                  ) : (
                    mainInfo
                  )}
                </View>

                {/* Row buttons sit outside the rowLink Pressable so clicks never conflict on web or native */}
                {(() => {
                  const visibleButtons = (component.rowButtons ?? []).filter((btn) => isRowButtonVisible(btn, row));
                  if (visibleButtons.length === 0) return null;
                  return (
                    <View style={[s.actions, { paddingTop: 2 }]}>
                      {visibleButtons.map((btn, btnIdx) => {
                        if (btn.action) {
                          const act = btn.action;
                          const actionKey = appActionId({ kind: "rowButton", button: btn });
                          return (
                            <Button
                              key={btn.id ?? btnIdx}
                              size="sm"
                              tone={btn.tone === "danger" ? "danger" : "normal"}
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
                              tone={btn.tone === "danger" ? "danger" : "normal"}
                              label={`${btn.label} →`}
                              onPress={() => host.follow(link, row)}
                            />
                          );
                        }
                        return null;
                      })}
                    </View>
                  );
                })()}
              </View>
            );
          })}
        </View>
      )}

      {/* Selection action bar when rows are chosen */}
      {component.batchAction && selected.length > 0 ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            backgroundColor: c.accentSoft,
            borderColor: c.accent + "66",
            borderWidth: 1,
            borderRadius: 14,
            paddingHorizontal: 12,
            paddingVertical: 10,
          }}
        >
          <View style={s.row}>
            <Text style={{ color: c.accent, fontWeight: "800", fontSize: 13 }}>{selected.length} chosen</Text>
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

      {/* Paging controls */}
      {query && state && (page > 1 || state.hasMore) ? (
        <View style={[s.row, { justifyContent: "space-between", paddingTop: 4 }]}>
          <Button
            size="sm"
            label="‹ Previous"
            disabled={page <= 1 || host.loading || host.offline}
            onPress={() => host.setPage(query, page - 1)}
          />
          <Text style={s.muted}>Page {page}</Text>
          <Button
            size="sm"
            label="Next ›"
            disabled={!state.hasMore || host.loading || host.offline}
            onPress={() => host.setPage(query, page + 1)}
          />
        </View>
      ) : null}
    </View>
  );
}
