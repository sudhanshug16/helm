import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { ComponentId, QueryId, StudioFiltersComponent } from "@helm/protocol";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Button, Field, Icon, Sheet, Text } from "../kit";
import { searchA11yLabel, searchPlaceholder, type InputValues, type MobileAppHost } from "./types";

/**
 * Phone-native search & filters bar:
 * - If the filter group has a text field, puts a clean flat search field right on the page.
 * - All filters open in a shared bottom Sheet ("Filters") with active count and 1-tap removable pills.
 */
export function FiltersPart({
  host,
  cid,
  component,
}: {
  host: MobileAppHost;
  cid: ComponentId;
  component: StudioFiltersComponent;
}) {
  const c = useThemeColors();
  const current = host.inputs(cid);
  const [open, setOpen] = useState(false);
  const [draft, showDraft] = useState<Record<string, string>>({});
  const typed = useRef<Record<string, string>>({});
  const setDraft = (next: Record<string, string>) => {
    typed.current = next;
    showDraft(next);
  };
  const type = (key: string, text: string) => setDraft({ ...typed.current, [key]: text });

  const searchField = useMemo(
    () => component.fields.find((f) => f.input === "text"),
    [component.fields],
  );
  const sheetFields = component.fields;

  const pageSortTarget = useMemo(() => {
    const page = host.doc.pages[host.entry.pageId];
    if (!page) return undefined;
    const visit = (ids: readonly ComponentId[]): { queryId: QueryId; columns: { field: string; label: string }[] } | undefined => {
      for (const id of ids) {
        const comp = host.doc.components[id];
        if (!comp) continue;
        if (comp.type === "table" && comp.query) {
          const cols = comp.columns.filter((col) => col.sortable && !col.from).map((col) => ({ field: col.field, label: col.label }));
          if (cols.length > 0) return { queryId: comp.query, columns: cols };
        }
        if (comp.type === "section") {
          const found = visit(comp.children);
          if (found) return found;
        } else if (comp.type === "tabs") {
          for (const tab of comp.tabs) {
            const found = visit(tab.children);
            if (found) return found;
          }
        } else if (comp.type === "columns") {
          for (const col of comp.columns) {
            const found = visit(col.children);
            if (found) return found;
          }
        }
      }
      return undefined;
    };
    return visit(page.components);
  }, [host.doc, host.entry.pageId]);
  const activeSort = pageSortTarget ? host.entry.state.sorts?.[pageSortTarget.queryId] : undefined;

  useEffect(() => {
    setDraft(
      Object.fromEntries(
        Object.entries(current ?? {}).map(([k, v]) => [k, v === null || v === undefined ? "" : String(v)]),
      ),
    );
  }, [current]);

  if (component.fields.length === 0) return null;

  const activeEntries = component.fields
    .map((field) => {
      const val = current?.[field.key];
      if (val === undefined || val === null || val === "") return undefined;
      const optionLabel = field.options?.find((o) => String(o.value) === String(val))?.label;
      return { field, display: optionLabel ?? String(val) };
    })
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));

  const nonSearchActiveCount = activeEntries.filter((e) => e.field.key !== searchField?.key).length;

  function commitValues(source: Record<string, string>) {
    const values: InputValues = {};
    for (const field of component.fields) {
      const raw = source[field.key]?.trim();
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

  function applySheet() {
    commitValues(typed.current);
    setOpen(false);
  }

  function clearAll() {
    setDraft({});
    host.setInputs(cid, undefined);
    setOpen(false);
  }

  function removeOne(key: string) {
    const next = { ...typed.current };
    delete next[key];
    setDraft(next);
    commitValues(next);
  }

  const filterButtonLabel = nonSearchActiveCount > 0
    ? `Filters (${nonSearchActiveCount})`
    : activeEntries.length > 0 && !searchField
      ? `Filters (${activeEntries.length})`
      : "Filters";

  const pillOption = (label: string, selected: boolean, onPress: () => void, disabled = false) => (
    <Pressable
      key={label}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.pill,
        {
          backgroundColor: selected ? c.primary : pressed ? c.press : c.surface,
          borderRadius: radius.sm,
          opacity: disabled ? 0.45 : 1,
        },
      ]}
    >
      <Text variant="meta" weight="medium" tone={selected ? "primaryInk" : "muted"}>
        {label}
      </Text>
    </Pressable>
  );

  return (
    <View style={styles.wrap}>
      <View style={styles.bar}>
        {searchField ? (
          <Field
            value={draft[searchField.key] ?? ""}
            onChangeText={(text) => type(searchField.key, text)}
            placeholder={searchPlaceholder(searchField.label)}
            returnKeyType="search"
            autoCapitalize="none"
            autoCorrect={false}
            onSubmitEditing={() => commitValues(typed.current)}
            onBlur={() => commitValues(typed.current)}
            accessibilityLabel={searchA11yLabel(searchField.label)}
            leading={<Icon name="search" size={16} color={c.subtle} />}
            onClear={() => removeOne(searchField.key)}
            containerStyle={styles.flex1}
          />
        ) : null}

        {sheetFields.length > (searchField ? 1 : 0) || Boolean(pageSortTarget) ? (
          <Button
            label={filterButtonLabel}
            tone={nonSearchActiveCount > 0 || (!searchField && activeEntries.length > 0) ? "accent" : "secondary"}
            onPress={() => setOpen(true)}
            accessibilityLabel="Open filters"
            style={styles.filterBtn}
          />
        ) : null}
      </View>

      {activeEntries.length > 0 ? (
        <View style={styles.pillRow}>
          {activeEntries.map(({ field, display }) => (
            <Pressable
              key={field.key}
              accessibilityRole="button"
              accessibilityLabel={`${field.label}: ${display} ✕`}
              onPress={() => removeOne(field.key)}
              style={[styles.activePill, { backgroundColor: c.accentSoft, borderRadius: radius.sm }]}
            >
              <Text variant="caption" weight="medium" tone="accent">
                {field.label}: {display}
              </Text>
              <Icon name="close" size={12} color={c.accent} />
            </Pressable>
          ))}
          {activeEntries.length > 1 ? (
            <Button size="sm" tone="ghost" label="Clear all" onPress={clearAll} />
          ) : null}
        </View>
      ) : null}

      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title="Filters"
        footer={
          <View style={styles.footerRow}>
            <Button label="Clear all" tone="ghost" disabled={Object.values(draft).every((v) => !v)} onPress={clearAll} />
            <Button tone="primary" label="Show results" onPress={applySheet} />
          </View>
        }
      >
        {sheetFields.map((field) => (
          <View key={field.key} style={styles.fieldGroup}>
            {field.input === "select" ? (
              <>
                <Text variant="meta" weight="medium" tone="muted">{field.label}</Text>
                <View style={styles.pillRow}>
                  {(field.options ?? []).map((option) => {
                    const selected = draft[field.key] === String(option.value);
                    return pillOption(option.label, selected, () =>
                      type(field.key, selected ? "" : String(option.value)),
                    );
                  })}
                </View>
              </>
            ) : (
              <Field
                label={field.label}
                value={draft[field.key] ?? ""}
                onChangeText={(text) => type(field.key, text)}
                placeholder={field.input === "date" ? "YYYY-MM-DD" : field.label}
                keyboardType={field.input === "number" ? "decimal-pad" : "default"}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="done"
                accessibilityLabel={field.label}
              />
            )}
          </View>
        ))}

        {pageSortTarget ? (
          <View style={[styles.sortGroup, { borderTopColor: c.line }]}>
            <Text variant="meta" weight="medium" tone="muted">Sort by</Text>
            <View style={styles.pillRow}>
              {pageSortTarget.columns.map((col) => {
                const isSelected = activeSort?.field === col.field;
                return pillOption(
                  `${col.label}${isSelected ? (activeSort?.dir === "asc" ? " ↑" : " ↓") : ""}`,
                  isSelected,
                  () => host.setSort(pageSortTarget.queryId, col.field),
                  host.offline,
                );
              })}
            </View>
          </View>
        ) : null}
      </Sheet>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    gap: space.sm,
  },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  flex1: {
    flex: 1,
  },
  filterBtn: {
    flexShrink: 0,
  },
  pillRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.xs,
  },
  pill: {
    minHeight: 36,
    paddingHorizontal: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  activePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 32,
    paddingHorizontal: 10,
  },
  fieldGroup: {
    gap: space.xs,
  },
  sortGroup: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: space.md,
    gap: space.xs,
  },
  footerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: space.sm,
  },
});
