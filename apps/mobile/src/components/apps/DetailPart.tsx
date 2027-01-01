import { useEffect, useMemo } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { appActionId, isActionVisibleForRow, readField, type ComponentId, type StudioDetailComponent, type StudioFormat, type StudioLink, type StudioRow } from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { Button, Chip, EmptyState, monoFont, useUi } from "../ui";
import { PartErrorCard } from "./PartErrorCard";
import {
  badgeToneFor, connectionForSlot, displayValue, present, sourceRows,
  type FootActionItem, type MobileAppHost,
} from "./types";

function DetailValue({
  host,
  value,
  format,
  fieldHint,
  link,
  row,
}: {
  host: MobileAppHost;
  value: unknown;
  format?: StudioFormat;
  fieldHint?: { field?: string; label?: string; currency?: unknown };
  link?: StudioLink;
  row?: StudioRow;
}) {
  const c = useThemeColors();
  const text = displayValue(value, format, fieldHint);
  if (link && text !== "—") {
    const resolved = host.resolve(link, row, value);
    if (resolved.kind === "page" || resolved.kind === "url" || resolved.kind === "record") {
      return (
        <Pressable accessibilityRole="link" hitSlop={6} onPress={() => host.follow(link, row, value)}>
          <Text style={{ color: c.accent, fontSize: 14, fontWeight: "700", textDecorationLine: "underline" }}>
            {text}
          </Text>
        </Pressable>
      );
    }
  }
  if (format === "badge" && text !== "—") {
    return <Chip label={text} tone={badgeToneFor(value)} selected />;
  }
  return (
    <Text
      selectable
      style={{
        color: text === "—" ? c.muted : c.text,
        fontSize: 14,
        lineHeight: 20,
        fontFamily: format === "mono" ? monoFont : undefined,
      }}
    >
      {text}
    </Text>
  );
}

/**
 * Record detail card:
 * - Shows a clean title (never leaks raw DB primary keys when `titleField` is shown).
 * - Pins the record's actions to the foot of the phone screen for easy thumb reach!
 */
export function DetailPart({
  host,
  cid,
  component,
}: {
  host: MobileAppHost;
  cid: ComponentId;
  component: StudioDetailComponent;
}) {
  const s = useUi();
  const c = useThemeColors();
  const query = component.query;
  const state = query ? host.pageData?.sources[query] : undefined;
  const row = sourceRows(state)?.[0];
  const queryDef = query ? host.doc.queries[query] : undefined;
  const connSlot = queryDef && "connection" in queryDef ? queryDef.connection : undefined;
  const connMatch = connectionForSlot(host.pageData?.connections, connSlot);
  const titleVal = row && component.titleField ? readField(row, component.titleField) : undefined;
  const titleText = present(titleVal) ? displayValue(titleVal) : undefined;
  // Promote the status badge next to the title and omit it from the field list so status never stands twice.
  const statusField = useMemo(
    () =>
      component.fields.find((f) => f.format === "badge" && /status|state/i.test(`${f.field} ${f.label}`))
      ?? component.fields.find((f) => /status|state/i.test(f.field) && f.field !== component.titleField),
    [component.fields, component.titleField],
  );
  const statusVal = row && statusField ? readField(row, statusField.field) : undefined;
  const hasHeaderStatus = Boolean(titleText && statusField && present(statusVal));
  const displayFields = useMemo(
    () => (hasHeaderStatus && statusField ? component.fields.filter((f) => f !== statusField) : component.fields),
    [component.fields, hasHeaderStatus, statusField],
  );

  const visibleActions = useMemo(
    () => (row ? (component.actions ?? []).filter((act) => isActionVisibleForRow(act, row)) : []),
    [component.actions, row],
  );

  // Register this record's actions for the sticky bottom bar on the phone screen.
  const registerFoot = host.registerFootActions;
  useEffect(() => {
    if (!registerFoot) return;
    if (!row || visibleActions.length === 0) {
      registerFoot([]);
      return;
    }
    const items: FootActionItem[] = visibleActions.map((act, idx) => {
      const actionKey = appActionId({ kind: "detailAction", action: act });
      return {
        key: act.id ?? `${cid}-act-${idx}`,
        label: act.label,
        tone: act.tone,
        disabled: host.offline || !actionKey,
        onPress: () => {
          if (!actionKey) return;
          host.runAction({
            actionKey,
            label: act.label,
            tone: act.tone,
            componentId: cid,
            row,
            targetLabel: titleText ?? "this record",
            confirm: act.confirm,
          });
        },
      };
    });
    registerFoot(items);
    return () => registerFoot([]);
  }, [cid, component.actions, host, registerFoot, row, titleText, visibleActions]);

  return (
    <View style={{ gap: 10 }}>
      {!(connMatch && connMatch.state !== "matched") && state && state.status !== "ok" ? (
        <PartErrorCard
          host={host}
          state={state}
          queryId={query}
          componentId={cid}
          noun="details"
          customErrorText={component.errorText}
          hasLastGood={Boolean(row)}
        />
      ) : null}

      {!row ? (
        host.loading ? (
          <View style={[s.panel, { alignItems: "center", paddingVertical: 20, gap: 8 }]}>
            <ActivityIndicator color={c.accent} />
            <Text style={s.muted}>Loading details…</Text>
          </View>
        ) : state?.status === "error" || (connMatch && connMatch.state !== "matched") ? null : (
          <View style={s.panel}>
            <EmptyState title="Record not found" body={component.emptyText ?? "We couldn't find this record."} />
          </View>
        )
      ) : (
        <View style={[s.panel, { padding: 16, gap: 12, opacity: host.loading ? 0.65 : 1 }]}>
          {titleText ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <Text accessibilityRole="header" style={[s.subheading, { flex: 1, minWidth: 0 }]}>
                {titleText}
              </Text>
              {hasHeaderStatus ? (
                <Chip label={displayValue(statusVal, "badge")} tone={badgeToneFor(statusVal)} selected />
              ) : null}
            </View>
          ) : null}

          <View style={{ gap: 10 }}>
            {displayFields.map((field, index) => (
              <View
                key={field.id ?? `${field.field}-${index}`}
                style={[
                  { flexDirection: "row", alignItems: "flex-start", gap: 12 },
                  index > 0 ? { borderTopWidth: 1, borderTopColor: c.line + "55", paddingTop: 10 } : null,
                ]}
              >
                <Text style={{ color: c.muted, fontSize: 13, width: "36%", maxWidth: 120, flexShrink: 0 }} numberOfLines={2}>
                  {field.label}
                </Text>
                <View style={{ flex: 1, alignItems: "flex-start", minWidth: 0 }}>
                  <DetailValue
                    host={host}
                    value={readField(row, field.field)}
                    format={field.format}
                    fieldHint={{ field: field.field, label: field.label, currency: row.currency }}
                    link={field.link}
                    row={row}
                  />
                </View>
              </View>
            ))}
          </View>

          {/* Fallback inline actions if no screen-level foot bar is mounted (e.g., inside a dialog) */}
          {!registerFoot && visibleActions.length > 0 ? (
            <View style={[s.actions, s.divider]}>
              {visibleActions.map((act, idx) => {
                const actionKey = appActionId({ kind: "detailAction", action: act });
                return (
                  <Button
                    key={act.id ?? idx}
                    tone={act.tone === "danger" ? "danger" : act.tone === "accent" ? "primary" : "normal"}
                    label={act.label}
                    disabled={host.offline || !actionKey}
                    onPress={() => {
                      if (!actionKey) return;
                      host.runAction({
                        actionKey,
                        label: act.label,
                        tone: act.tone,
                        componentId: cid,
                        row,
                        targetLabel: titleText ?? "this record",
                        confirm: act.confirm,
                      });
                    }}
                  />
                );
              })}
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}
