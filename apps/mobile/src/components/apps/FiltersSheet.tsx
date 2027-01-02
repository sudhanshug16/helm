import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { ComponentId, QueryId, StudioFiltersComponent } from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { Button, Chip, ModalSheet, useUi } from "../ui";
import { CloseIcon, SearchIcon } from "../Icons";
import { searchA11yLabel, searchPlaceholder, type InputValues, type MobileAppHost } from "./types";

/**
 * Phone-native search & filters bar:
 * - If the filter group has a text field, puts a thumb-friendly search box right on the page.
 * - All filters open in a clean bottom sheet ("Filters") with an active-count pill and 1-tap removable chips.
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
  const s = useUi();
  const c = useThemeColors();
  const current = host.inputs(cid);
  const [open, setOpen] = useState(false);
  const [draft, showDraft] = useState<Record<string, string>>({});
  // What is typed, at once: "search" right after the last letter comes before the screen is drawn again.
  const typed = useRef<Record<string, string>>({});
  const setDraft = (next: Record<string, string>) => {
    typed.current = next;
    showDraft(next);
  };
  const type = (key: string, text: string) => setDraft({ ...typed.current, [key]: text });

  // Pick the first text field for inline quick search so the person can search without opening a sheet.
  const searchField = useMemo(
    () => component.fields.find((f) => f.input === "text"),
    [component.fields],
  );
  const sheetFields = component.fields;

  // Discover sortable columns from any table on this page so Sort lives inside the Filters sheet.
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

  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        {searchField ? (
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: c.panel, borderWidth: 1, borderColor: c.line, borderRadius: 12, paddingHorizontal: 10, minHeight: 44 }}>
            <SearchIcon size={15} color={c.muted} />
            <TextInput
              value={draft[searchField.key] ?? ""}
              onChangeText={(text) => type(searchField.key, text)}
              placeholder={searchPlaceholder(searchField.label)}
              placeholderTextColor={c.muted}
              returnKeyType="search"
              autoCapitalize="none"
              autoCorrect={false}
              onSubmitEditing={() => commitValues(typed.current)}
              onBlur={() => commitValues(typed.current)}
              accessibilityLabel={searchA11yLabel(searchField.label)}
              style={{ flex: 1, minWidth: 0, minHeight: 44, color: c.text, fontSize: 15, paddingVertical: 7 }}
            />
            {draft[searchField.key] ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Clear ${searchField.label}`}
                hitSlop={6}
                onPress={() => removeOne(searchField.key)}
                style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center", marginRight: -10 }}
              >
                <CloseIcon size={14} color={c.muted} />
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {sheetFields.length > (searchField ? 1 : 0) || Boolean(pageSortTarget) ? (
          <Button
            label={filterButtonLabel}
            tone={nonSearchActiveCount > 0 || (!searchField && activeEntries.length > 0) ? "accent" : "normal"}
            onPress={() => setOpen(true)}
            accessibilityLabel="Open filters"
            style={{ flexShrink: 0 }}
          />
        ) : null}
      </View>

      {activeEntries.length > 0 ? (
        <View style={s.actions}>
          {activeEntries.map(({ field, display }) => (
            <Chip
              key={field.key}
              label={`${field.label}: ${display} ✕`}
              tone="accent"
              selected
              onPress={() => removeOne(field.key)}
            />
          ))}
          {activeEntries.length > 1 ? (
            <Chip label="Clear all" onPress={clearAll} />
          ) : null}
        </View>
      ) : null}

      <ModalSheet
        visible={open}
        onClose={() => setOpen(false)}
        title="Filters"
        footer={
          <View style={[s.actions, { justifyContent: "space-between" }]}>
            <Button label="Clear all" disabled={Object.values(draft).every((v) => !v)} onPress={clearAll} />
            <Button tone="primary" label="Show results" onPress={applySheet} />
          </View>
        }
      >
        {sheetFields.map((field) => (
          <View key={field.key} style={{ gap: 6 }}>
            <Text style={s.label}>{field.label}</Text>
            {field.input === "select" ? (
              <View style={s.actions}>
                {(field.options ?? []).map((option) => {
                  const selected = draft[field.key] === String(option.value);
                  return (
                    <Chip
                      key={String(option.value)}
                      label={option.label}
                      selected={selected}
                      onPress={() =>
                        type(field.key, selected ? "" : String(option.value))
                      }
                    />
                  );
                })}
              </View>
            ) : (
              <TextInput
                value={draft[field.key] ?? ""}
                onChangeText={(text) => type(field.key, text)}
                placeholder={field.input === "date" ? "YYYY-MM-DD" : field.label}
                placeholderTextColor={c.muted}
                keyboardType={field.input === "number" ? "decimal-pad" : "default"}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="done"
                style={s.input}
                accessibilityLabel={field.label}
              />
            )}
          </View>
        ))}
        {pageSortTarget ? (
          <View style={[s.divider, { gap: 6, paddingTop: 10 }]}>
            <Text style={s.label}>Sort by</Text>
            <View style={s.actions}>
              {pageSortTarget.columns.map((col) => {
                const isSelected = activeSort?.field === col.field;
                return (
                  <Chip
                    key={col.field}
                    label={`${col.label}${isSelected ? (activeSort?.dir === "asc" ? " ↑" : " ↓") : ""}`}
                    selected={isSelected}
                    disabled={host.offline}
                    onPress={() => host.setSort(pageSortTarget.queryId, col.field)}
                  />
                );
              })}
            </View>
          </View>
        ) : null}
      </ModalSheet>
    </View>
  );
}
