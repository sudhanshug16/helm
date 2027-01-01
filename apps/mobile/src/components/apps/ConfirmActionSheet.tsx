import { Text, View } from "react-native";
import type { AppsActionResult } from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { Banner, Button, Feedback, ModalSheet, monoFont, useUi } from "../ui";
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
  const s = useUi();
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
    <ModalSheet
      visible={Boolean(pending)}
      onClose={() => { if (!busy) onCancel(); }}
      title={title}
      footer={
        !pending ? undefined : isUncertain ? (
          <View style={[s.actions, { justifyContent: "flex-end" }]}>
            <Button label="Close" onPress={onCancel} />
            <Button tone="primary" label="Check the page now" onPress={onCheckResult} />
          </View>
        ) : (
          <View style={[s.actions, { justifyContent: "flex-end" }]}>
            <Button label="Cancel" disabled={busy} onPress={onCancel} />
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
        <Banner
          tone="gold"
          title="Connection dropped mid-action"
          body={
            pending.error
            || "The reply was lost before we heard back. We did not send it a second time so nothing happens twice. Check the page to see if it went through."
          }
        />
      ) : (
        <>
          {pending.targetLabel ? (
            <View style={[s.panelClear, { padding: 12, gap: 2, backgroundColor: c.panelAlt }]}>
              <Text style={s.muted}>Record</Text>
              <Text style={{ color: c.text, fontSize: 15, fontWeight: "800" }}>{pending.targetLabel}</Text>
            </View>
          ) : null}

          {pending.confirm?.message ? (
            <Text style={s.body}>{pending.confirm.message}</Text>
          ) : null}

          {pending.summary ? (
            <View style={[s.panelClear, { padding: 12, gap: 8 }]}>
              <Text style={[s.muted, { fontSize: 11, fontWeight: "800", textTransform: "uppercase", letterSpacing: 0.6 }]}>
                What Helm will send
              </Text>
              <Text style={{ color: c.text, fontSize: 14, lineHeight: 20 }}>
                <Text style={{ fontWeight: "700" }}>{pending.label || humanizeValue(pending.summary.tool)}</Text>
                {" via "}
                <Text style={{ fontWeight: "700" }}>{humanizeValue(pending.summary.connection)}</Text>
              </Text>
              {argEntries.length > 0 ? (
                <View style={[s.divider, { gap: 6, paddingTop: 8 }]}>
                  {argEntries.map(([key, val]) => (
                    <View key={key} style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
                      <Text style={[s.muted, { width: 100 }]} numberOfLines={2}>{humanizeValue(key)}</Text>
                      <Text style={[s.body, { flex: 1, fontSize: 13 }]} selectable>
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
                <Text style={[s.muted, { color: c.green }]}>This action can be undone.</Text>
              ) : null}
              <Text style={[s.muted, { fontSize: 11, fontFamily: monoFont, paddingTop: 4 }]}>
                {pending.summary.connection} · {pending.summary.tool}
              </Text>
            </View>
          ) : null}

          <Feedback text={pending.error} error />
        </>
      )}
    </ModalSheet>
  );
}
