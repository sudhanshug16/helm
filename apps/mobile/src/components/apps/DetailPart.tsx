import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Image, Linking, Pressable, StyleSheet, View } from "react-native";
import {
  appActionId, isActionVisibleForRow, readField, studioImageSource,
  type ComponentId, type StudioDetailComponent, type StudioDetailField, type StudioFormat, type StudioLink, type StudioRow,
} from "@helm/protocol";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Button, Icon, Text } from "../kit";
import { AppBadge } from "./AppPrimitives";
import { PartErrorCard } from "./PartErrorCard";
import {
  badgeToneFor, connectionForSlot, displayValue, present, sourceRows,
  type FootActionItem, type MobileAppHost,
} from "./types";

const TECHNICAL_DETAIL_FIELD_RE = /^(id|lat|lng|latitude|longitude|.*_id|.*_uuid|.*_key)$/i;
const IMAGE_URL_PATH_RE = /\.(?:jpe?g|png|webp|gif|avif|svg)$/i;

function safeImageUrl(value: unknown, fieldName?: string): string | undefined {
  if (typeof value !== "string") return undefined;
  const checked = studioImageSource(value.trim());
  if (!checked) return undefined;
  if (checked.startsWith("data:image/")) return checked;
  try {
    const parsed = new URL(checked);
    if (IMAGE_URL_PATH_RE.test(parsed.pathname)) return checked;
    if (fieldName && /(?:photo|image|avatar|picture|pic)_url$/i.test(fieldName)) return checked;
  } catch {
    return undefined;
  }
  return undefined;
}

function MobileImageOrLink({ url, label }: { url: string; label: string }) {
  const c = useThemeColors();
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <Pressable
        accessibilityRole="link"
        onPress={() => void Linking.openURL(url)}
        style={styles.linkHit}
      >
        <Text variant="body" weight="medium" tone="accent" style={styles.underline}>
          Open {label.toLowerCase()} ↗
        </Text>
      </Pressable>
    );
  }
  return (
    <Pressable accessibilityRole="link" onPress={() => void Linking.openURL(url)} style={styles.fullWidth}>
      <Image
        accessibilityLabel={label}
        source={{ uri: url }}
        resizeMode="cover"
        onError={() => setFailed(true)}
        style={[styles.photo, { borderRadius: radius.sm, backgroundColor: c.canvas }]}
      />
    </Pressable>
  );
}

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
  fieldHint?: { field?: string; label?: string; currency?: unknown; columnCurrency?: string; row?: StudioRow };
  link?: StudioLink;
  row?: StudioRow;
}) {
  const imgUrl = !link ? safeImageUrl(value, fieldHint?.field) : undefined;
  if (imgUrl) {
    return <MobileImageOrLink url={imgUrl} label={(fieldHint?.label || "Photo").replace(/\s+url$/i, "")} />;
  }
  const text = displayValue(value, format, fieldHint);
  if (link && text !== "—") {
    const resolved = host.resolve(link, row, value);
    if (resolved.kind === "page" || resolved.kind === "url" || resolved.kind === "record") {
      return (
        <Pressable accessibilityRole="link" hitSlop={6} onPress={() => host.follow(link, row, value)}>
          <Text variant="body" weight="medium" tone="accent" style={styles.underline}>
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
    <Text
      selectable
      variant="body"
      tone={text === "—" ? "muted" : "default"}
      mono={format === "mono"}
      tabular={format === "number" || format === "date" || format === "datetime"}
    >
      {text}
    </Text>
  );
}

/**
 * Flat record detail view:
 * - Single clean `c.surface` container with hairline dividers between fields.
 * - Pins the record's actions to the foot of the phone screen for easy thumb reach.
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
  const c = useThemeColors();
  const query = component.query;
  const state = query ? host.pageData?.sources[query] : undefined;
  const row = sourceRows(state)?.[0];
  const queryDef = query ? host.doc.queries[query] : undefined;
  const connSlot = queryDef && "connection" in queryDef ? queryDef.connection : undefined;
  const connMatch = connectionForSlot(host.pageData?.connections, connSlot);
  const titleVal = row && component.titleField ? readField(row, component.titleField) : undefined;
  const titleText = present(titleVal) ? displayValue(titleVal) : undefined;
  const statusField = useMemo(
    () =>
      component.fields.find((f) => f.format === "badge" && /status|state/i.test(`${f.field} ${f.label}`))
      ?? component.fields.find((f) => /status|state/i.test(f.field) && f.field !== component.titleField),
    [component.fields, component.titleField],
  );
  const statusVal = row && statusField ? readField(row, statusField.field) : undefined;
  const hasHeaderStatus = Boolean(titleText && statusField && present(statusVal));
  const [moreOpen, setMoreOpen] = useState(false);
  const { primaryFields, technicalFields } = useMemo(() => {
    const base = hasHeaderStatus && statusField
      ? component.fields.filter((f) => f !== statusField)
      : component.fields;
    const technical: StudioDetailField[] = [];
    const primary: StudioDetailField[] = [];
    for (const f of base) {
      if (TECHNICAL_DETAIL_FIELD_RE.test(f.field)) technical.push(f);
      else primary.push(f);
    }
    if (primary.length === 0) return { primaryFields: technical, technicalFields: [] as StudioDetailField[] };
    return { primaryFields: primary, technicalFields: technical };
  }, [component.fields, hasHeaderStatus, statusField]);

  const visibleActions = useMemo(
    () => (row ? (component.actions ?? []).filter((act) => isActionVisibleForRow(act, row)) : []),
    [component.actions, row],
  );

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
    <View style={styles.root}>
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
          <View style={styles.loadingBlock}>
            <ActivityIndicator color={c.subtle} />
            <Text variant="meta" tone="muted">Loading details…</Text>
          </View>
        ) : state?.status === "error" || (connMatch && connMatch.state !== "matched") ? null : (
          (() => {
            const missingParam = Boolean(
              queryDef && queryDef.kind === "get" && "param" in queryDef.id && !present(host.params[queryDef.id.param]),
            );
            return (
              <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md }]}>
                <Text variant="body" weight="semibold">
                  {missingParam ? "No record open" : host.offline ? "You're offline" : "Record not found"}
                </Text>
                <Text variant="meta" tone="muted">
                  {missingParam
                    ? "Open a record to see its details."
                    : host.offline
                      ? "Reconnect to load this record."
                      : (component.emptyText ?? "We couldn't find this record.")}
                </Text>
              </View>
            );
          })()
        )
      ) : (
        <View style={[styles.surface, { backgroundColor: c.surface, borderRadius: radius.md, opacity: host.loading ? 0.65 : 1 }]}>
          {titleText ? (
            <View style={styles.titleRow}>
              <Text accessibilityRole="header" variant="title" weight="semibold" style={styles.flex1}>
                {titleText}
              </Text>
              {hasHeaderStatus ? <AppBadge label={displayValue(statusVal, "badge")} tone={badgeToneFor(statusVal)} /> : null}
            </View>
          ) : null}

          <View style={styles.fieldList}>
            {primaryFields.map((field, index) => (
              <View
                key={field.id ?? `${field.field}-${index}`}
                style={[
                  styles.fieldRow,
                  index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line, paddingTop: space.sm } : null,
                ]}
              >
                <Text variant="meta" tone="muted" numberOfLines={2} style={styles.fieldLabel}>
                  {field.label.replace(/\s+(url|cents|paise|paisa|pence|fils)$/i, "")}
                </Text>
                <View style={styles.fieldValue}>
                  <DetailValue
                    host={host}
                    value={readField(row, field.field)}
                    format={field.format}
                    fieldHint={{
                      field: field.field,
                      label: field.label,
                      ...(field.currency ? { columnCurrency: field.currency } : {}),
                      ...(state?.currency ? { currency: state.currency } : {}),
                      row,
                    }}
                    link={field.link}
                    row={row}
                  />
                </View>
              </View>
            ))}
          </View>

          {technicalFields.length > 0 ? (
            <View style={[styles.moreWrap, { borderTopColor: c.line }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: moreOpen }}
                onPress={() => setMoreOpen((v) => !v)}
                style={styles.moreButton}
              >
                <Text variant="meta" weight="medium" tone="muted">
                  More details ({technicalFields.length})
                </Text>
                <Icon name={moreOpen ? "chevron-down" : "chevron-right"} size={15} color={c.subtle} />
              </Pressable>
              {moreOpen ? (
                <View style={styles.moreList}>
                  {technicalFields.map((field, index) => (
                    <View
                      key={field.id ?? `tech-${field.field}-${index}`}
                      style={[
                        styles.fieldRow,
                        index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line, paddingTop: space.sm } : null,
                      ]}
                    >
                      <Text variant="meta" tone="muted" numberOfLines={2} style={styles.fieldLabel}>
                        {field.label}
                      </Text>
                      <View style={styles.fieldValue}>
                        <DetailValue
                          host={host}
                          value={readField(row, field.field)}
                          format={field.format}
                          fieldHint={{
                            field: field.field,
                            label: field.label,
                            ...(field.currency ? { columnCurrency: field.currency } : {}),
                            ...(state?.currency ? { currency: state.currency } : {}),
                            row,
                          }}
                          link={field.link}
                          row={row}
                        />
                      </View>
                    </View>
                  ))}
                </View>
              ) : null}
            </View>
          ) : null}

          {!registerFoot && visibleActions.length > 0 ? (
            <View style={[styles.inlineActions, { borderTopColor: c.line }]}>
              {visibleActions.map((act, idx) => {
                const actionKey = appActionId({ kind: "detailAction", action: act });
                return (
                  <Button
                    key={act.id ?? idx}
                    tone={act.tone === "danger" ? "danger" : act.tone === "accent" ? "primary" : "secondary"}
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

const styles = StyleSheet.create({
  root: {
    gap: space.sm,
  },
  loadingBlock: {
    alignItems: "center",
    paddingVertical: space.xl,
    gap: space.sm,
  },
  surface: {
    padding: space.gutter,
    gap: space.md,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  flex1: {
    flex: 1,
    minWidth: 0,
  },
  fieldList: {
    gap: space.sm,
  },
  fieldRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.md,
  },
  fieldLabel: {
    width: "36%",
    maxWidth: 120,
    flexShrink: 0,
  },
  fieldValue: {
    flex: 1,
    alignItems: "flex-start",
    minWidth: 0,
  },
  moreWrap: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: space.xxs,
  },
  moreButton: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  moreList: {
    gap: space.sm,
    paddingTop: space.xs,
  },
  inlineActions: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: space.md,
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.sm,
  },
  linkHit: {
    minHeight: 44,
    justifyContent: "center",
  },
  underline: {
    textDecorationLine: "underline",
  },
  fullWidth: {
    width: "100%",
  },
  photo: {
    width: "100%",
    height: 150,
  },
});
