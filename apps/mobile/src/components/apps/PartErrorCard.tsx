import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { toPlainError, type AppConnectionMatch, type AppSourceState, type ComponentId, type QueryId } from "@helm/protocol";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Button, Icon, Text } from "../kit";
import { shortClockTime, type MobileAppHost } from "./types";

function titleForError(state: AppSourceState, noun: string): { title: string; danger: boolean } {
  switch (state.errorKind) {
    case "not_signed_in":
      return { title: `Sign in needed for ${noun}`, danger: false };
    case "not_allowed":
      return { title: `You don't have access to ${noun}`, danger: false };
    case "server_away":
      return { title: `Can't reach the server for ${noun}`, danger: false };
    case "too_slow":
      return { title: `${noun} took too long to load`, danger: false };
    case "changed":
      return { title: `${noun} needs an update`, danger: false };
    default:
      return { title: `Couldn't load ${noun}`, danger: true };
  }
}

function bodyForError(state: AppSourceState, customErrorText?: string): { body: string; details?: string } {
  const plain = toPlainError(state.errorMessage?.trim() || customErrorText?.trim() || "", {
    ...(state.errorKind ? { kind: state.errorKind } : {}),
    ...(state.errorDetails ? { details: state.errorDetails } : {}),
    ...(state.schemaDiff ? { schemaDiff: state.schemaDiff } : {}),
    ...(customErrorText?.trim() ? { fallback: customErrorText.trim() } : {}),
  });
  return {
    body: plain.message,
    ...(plain.details ? { details: plain.details } : {}),
  };
}

/**
 * Per-part connection prompt: shown inline when a part needs sign-in, consent,
 * or choosing between matching connections.
 */
export function ConnectionPromptCard({
  match,
  offline,
  onBind,
  onRefresh,
}: {
  match: AppConnectionMatch;
  offline: boolean;
  onBind: (slot: string, connectionId: string) => Promise<void>;
  onRefresh: () => void;
}) {
  const c = useThemeColors();
  const [busy, setBusy] = useState(false);

  async function choose(connectionId: string) {
    setBusy(true);
    try {
      await onBind(match.slot, connectionId);
    } finally {
      setBusy(false);
    }
  }

  if (match.state === "matched") return null;

  if (match.state === "needs_consent" && match.candidates[0]) {
    const target = match.candidates[0];
    return (
      <View accessibilityRole="alert" style={[styles.card, { backgroundColor: c.accentSoft, borderRadius: radius.sm }]}>
        <Text variant="meta" weight="semibold" tone="accent">
          Let this app use {match.name}?
        </Text>
        <Text variant="meta" tone="muted">
          {match.why}{target.url ? ` (${target.url})` : ""}
        </Text>
        <View style={styles.actions}>
          <Button
            size="sm"
            tone="primary"
            label={`Allow ${target.name}`}
            loading={busy}
            disabled={offline || busy}
            onPress={() => void choose(target.id)}
          />
        </View>
      </View>
    );
  }

  if (match.state === "ambiguous" && match.candidates.length > 0) {
    return (
      <View accessibilityRole="alert" style={[styles.card, { backgroundColor: c.warnSoft, borderRadius: radius.sm }]}>
        <Text variant="meta" weight="semibold" tone="warn">
          Choose which {match.name} connection to use
        </Text>
        <Text variant="meta" tone="muted">{match.why}</Text>
        <View style={styles.actions}>
          {match.candidates.map((cand) => (
            <Button
              key={cand.id}
              size="sm"
              tone="primary"
              label={cand.name}
              loading={busy}
              disabled={offline || busy}
              onPress={() => void choose(cand.id)}
            />
          ))}
        </View>
      </View>
    );
  }

  return (
    <View accessibilityRole="alert" style={[styles.card, { backgroundColor: c.warnSoft, borderRadius: radius.sm }]}>
      <Text variant="meta" weight="semibold" tone="warn">
        Sign in to {match.name}
      </Text>
      <Text variant="meta" tone="muted">
        {offline
          ? `${match.why} You're offline — sign in once you're back online.`
          : `${match.why} Sign in on your computer, then tap Try again.`}
      </Text>
      <View style={styles.actions}>
        <Button
          size="sm"
          tone="primary"
          label={`Sign in to ${match.name}`}
          disabled={offline}
          onPress={onRefresh}
        />
      </View>
    </View>
  );
}

/**
 * Error / cached-fallback notice scoped to one part so nothing breaks the page.
 * Shows why it failed, when the last good answer is from (if present), and plain actions:
 * "Try again", "Ask Helm to fix it", and (for company apps) "Tell the owner".
 */
export function PartErrorCard({
  host,
  state,
  queryId,
  componentId,
  noun,
  customErrorText,
  hasLastGood = false,
}: {
  host: MobileAppHost;
  state: AppSourceState;
  queryId?: QueryId;
  componentId?: ComponentId;
  noun: string;
  customErrorText?: string;
  hasLastGood?: boolean;
}) {
  const c = useThemeColors();
  const [reported, setReported] = useState(false);
  const [showDetails, setShowDetails] = useState(false);

  if (state.status === "ok") return null;

  const queryDef = queryId ? host.doc.queries[queryId] : undefined;
  const connSlot = queryDef && queryDef.kind !== "script" ? queryDef.connection : undefined;
  const connMatch = connSlot
    ? host.pageData?.connections?.find((m) => m.slot === connSlot)
    : undefined;
  if (
    state.errorKind === "not_signed_in" &&
    (connMatch?.state === "needs_consent" || connMatch?.state === "ambiguous")
  ) {
    return null;
  }

  if (state.status === "cached" && !state.errorKind && !state.errorMessage) {
    if (!state.stale) return null;
    if (host.offline) return null;

    const when = shortClockTime(state.fetchedAt);
    const canRetry = state.canRetry !== false && !host.offline;

    return (
      <View
        accessibilityRole="alert"
        style={[styles.staleStrip, { backgroundColor: c.warnSoft, borderRadius: radius.sm }]}
      >
        <Text variant="caption" weight="medium" tone="warn" style={styles.flex1}>
          {`Showing saved ${noun}${when ? ` from ${when}` : ""}`}
        </Text>
        {canRetry && queryId ? (
          <Button size="sm" tone="ghost" label="Refresh" onPress={() => host.retrySource(queryId)} />
        ) : null}
      </View>
    );
  }

  const { title, danger } = titleForError(state, noun);
  const { body, details } = bodyForError(state, customErrorText);
  const when = (hasLastGood || state.status === "cached") && state.fetchedAt ? shortClockTime(state.fetchedAt) : "";
  const canRetry = state.canRetry !== false && !host.offline;
  const canFix = (state.canFixWithHelm || state.errorKind === "changed" || state.errorKind === "broken") && !host.offline;
  const canTell = Boolean(state.canTellOwner ?? host.isCompanyApp) && !host.offline;

  return (
    <View
      accessibilityRole="alert"
      style={[styles.card, { backgroundColor: danger ? c.dangerSoft : c.warnSoft, borderRadius: radius.sm }]}
    >
      <View style={styles.head}>
        <Icon name={danger ? "alert-circle" : "alert-triangle"} size={16} color={danger ? c.danger : c.warn} />
        <Text variant="meta" weight="semibold" tone={danger ? "danger" : "warn"} style={styles.flex1}>
          {title}
        </Text>
      </View>
      <Text variant="meta" tone="muted">
        {`${body}${when ? ` Showing what was there at ${when} below.` : ""}`}
      </Text>
      <View style={styles.actions}>
        {canRetry ? (
          <Button
            size="sm"
            tone="primary"
            label="Try again"
            onPress={() => (queryId ? host.retrySource(queryId) : host.refresh())}
          />
        ) : null}
        {canFix ? (
          <Button
            size="sm"
            tone="secondary"
            label="Ask Helm to fix it"
            onPress={() =>
              host.fixWithHelm({
                componentId,
                queryId,
                label: noun,
                detail: `${title}: ${body}`,
              })
            }
          />
        ) : null}
        {canTell ? (
          <Button
            size="sm"
            tone="secondary"
            label={reported ? "Owner told" : "Tell the owner"}
            disabled={reported}
            onPress={() => {
              setReported(true);
              host.tellOwner({
                componentId,
                sourceId: queryId,
                title,
                detail: body,
              });
            }}
          />
        ) : null}
        {details ? (
          <Button
            size="sm"
            tone="ghost"
            label={showDetails ? "Hide details" : "Details"}
            onPress={() => setShowDetails((v) => !v)}
          />
        ) : null}
      </View>
      {showDetails && details ? (
        <View style={[styles.detailsBox, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
          <Text variant="caption" tone="muted" mono selectable>
            {details}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    padding: space.md,
    gap: space.sm,
  },
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  staleStrip: {
    paddingHorizontal: space.md,
    paddingVertical: space.xs,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.sm,
  },
  detailsBox: {
    padding: space.sm,
  },
  flex1: {
    flex: 1,
  },
});
