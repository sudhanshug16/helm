import { StyleSheet, View } from "react-native";
import type { AppsActionResult } from "@helm/protocol";
import { Button, ErrorLine, Sheet, Text } from "../kit";
import { radius, space, useThemeColors } from "../../lib/theme";
import { displayValue, humanizeValue } from "./types";

export interface PendingConfirmState {
  requestId: string;
  label: string;
  tone?: "neutral" | "accent" | "danger";
  targetLabel?: string;
  confirm?: AppsActionResult["confirm"];
  summary?: AppsActionResult["summary"];
  status: "confirm" | "uncertain" | "error";
  error?: string;
}

/**
 * Confirmation sheet for write actions (buttons, row actions, detail actions, forms, batch actions).
 * Always shows BOTH the app's plain-English confirmation words (naming the exact record)
 * AND Helm's unforgeable summary (which service, action, and arguments will be sent).
 * On lost/uncertain replies: never silently resends; explains clearly and lets the person check first.
 */
export function ConfirmActionSheet({
  pending,
  busy,
  onConfirm,
  onCancel,
  onCheckResult,
}: {
  pending: PendingConfirmState | undefined;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  onCheckResult: () => void;
}) {
  const c = useThemeColors();

  const isUncertain = pending?.status === "uncertain";
  const title = !pending
    ? undefined
    : isUncertain
      ? "We don't know whether it worked"
      : pending.confirm?.title || (pending.targetLabel ? `${pending.label}: ${pending.targetLabel}?` : `${pending.label}?`);
  const confirmLabel = pending?.confirm?.confirmLabel || pending?.label || "Confirm";
  const rawArgEntries = Object.entries(pending?.summary?.args ?? {});
  const argEntries = pending?.targetLabel
    ? rawArgEntries.filter(([k]) => !/^(id|record_?id|order_?id)$/i.test(k))
    : rawArgEntries;

  return (
    <Sheet
      open={Boolean(pending)}
      onClose={() => { if (!busy) onCancel(); }}
      dismissDisabled={busy}
      title={title}
      footer={
        !pending ? undefined : isUncertain ? (
          <View style={styles.footerRow}>
            <Button label="Close" tone="ghost" onPress={onCancel} />
            <Button tone="primary" label="Check the page now" onPress={onCheckResult} />
          </View>
        ) : (
          <View style={styles.footerRow}>
            <Button label="Cancel" tone="ghost" disabled={busy} onPress={onCancel} />
            <Button
              tone={pending.tone === "danger" ? "danger" : "primary"}
              loading={busy}
              label={confirmLabel}
              onPress={onConfirm}
            />
          </View>
        )
      }
    >
      {!pending ? null : isUncertain ? (
        <View style={[styles.surfaceBox, { backgroundColor: c.warnSoft, borderRadius: radius.sm }]}>
          <Text variant="meta" weight="semibold" tone="warn">
            Connection dropped mid-action
          </Text>
          <Text variant="meta" tone="muted">
            {pending.error ||
              "The reply was lost before we heard back. We did not send it a second time so nothing happens twice. Check the page to see if it went through."}
          </Text>
        </View>
      ) : (
        <>
          {pending.targetLabel ? (
            <View style={[styles.surfaceBox, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
              <Text variant="caption" tone="subtle">Record</Text>
              <Text variant="body" weight="semibold">{pending.targetLabel}</Text>
            </View>
          ) : null}

          {pending.confirm?.message ? <Text variant="body">{pending.confirm.message}</Text> : null}

          {pending.summary ? (
            <View style={[styles.surfaceBox, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
              <Text variant="caption" weight="medium" tone="subtle">
                What Helm will send
              </Text>
              <Text variant="meta">
                <Text variant="meta" weight="semibold">{pending.label || humanizeValue(pending.summary.tool)}</Text>
                {" via "}
                <Text variant="meta" weight="semibold">{humanizeValue(pending.summary.connection)}</Text>
              </Text>
              {argEntries.length > 0 ? (
                <View style={[styles.argsList, { borderTopColor: c.line }]}>
                  {argEntries.map(([key, val]) => (
                    <View key={key} style={styles.argRow}>
                      <Text variant="meta" tone="muted" numberOfLines={2} style={styles.argKey}>
                        {humanizeValue(key)}
                      </Text>
                      <Text variant="meta" selectable style={styles.argVal}>
                        {Array.isArray(val)
                          ? val.length > 5
                            ? `${val.slice(0, 5).map((v) => displayValue(v)).join(", ")} (+${val.length - 5} more)`
                            : val.map((v) => displayValue(v)).join(", ")
                          : displayValue(val, undefined, { field: key, label: humanizeValue(key), row: pending.summary?.args })}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}
              {pending.summary.undoable ? (
                <Text variant="caption" tone="ok">This action can be undone.</Text>
              ) : null}
              <Text variant="caption" tone="subtle" mono>
                {pending.summary.connection} · {pending.summary.tool}
              </Text>
            </View>
          ) : null}

          <ErrorLine error={pending.error} />
        </>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  footerRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: space.sm,
  },
  surfaceBox: {
    padding: space.md,
    gap: space.xs,
  },
  argsList: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: space.sm,
    marginTop: space.xxs,
    gap: space.xs,
  },
  argRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  argKey: {
    width: 100,
  },
  argVal: {
    flex: 1,
  },
});
