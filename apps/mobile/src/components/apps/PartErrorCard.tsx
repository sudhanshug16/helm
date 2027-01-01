import { useState } from "react";
import { Text, View } from "react-native";
import { toPlainError, type AppConnectionMatch, type AppSourceState, type ComponentId, type QueryId } from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { Banner, Button, useUi, type Tone } from "../ui";
import { shortClockTime, type MobileAppHost } from "./types";

function titleForError(state: AppSourceState, noun: string): { title: string; tone: Tone } {
  switch (state.errorKind) {
    case "not_signed_in":
      return { title: `Sign in needed for ${noun}`, tone: "gold" };
    case "not_allowed":
      return { title: `You don't have access to ${noun}`, tone: "gold" };
    case "server_away":
      return { title: `Can't reach the server for ${noun}`, tone: "gold" };
    case "too_slow":
      return { title: `${noun} took too long to load`, tone: "gold" };
    case "changed":
      return { title: `${noun} needs an update`, tone: "gold" };
    default:
      return { title: `Couldn't load ${noun}`, tone: "red" };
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
  const s = useUi();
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
      <Banner
        tone="accent"
        title={`Let this app use ${match.name}?`}
        body={`${match.why}${target.url ? ` (${target.url})` : ""}`}
        action={
          <View style={s.actions}>
            <Button
              size="sm"
              tone="primary"
              label={`Allow ${target.name}`}
              loading={busy}
              disabled={offline || busy}
              onPress={() => void choose(target.id)}
            />
          </View>
        }
      />
    );
  }

  if (match.state === "ambiguous" && match.candidates.length > 0) {
    return (
      <Banner
        tone="gold"
        title={`Choose which ${match.name} connection to use`}
        body={match.why}
        action={
          <View style={s.actions}>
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
        }
      />
    );
  }

  return (
    <Banner
      tone="gold"
      title={`Sign in to ${match.name}`}
      body={offline ? `${match.why} You're offline — sign in once you're back online.` : `${match.why} Sign in on your computer, then tap Try again.`}
      action={
        <View style={s.actions}>
          <Button
            size="sm"
            tone="primary"
            label={`Sign in to ${match.name}`}
            disabled={offline}
            onPress={onRefresh}
          />
        </View>
      }
    />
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
  const s = useUi();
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
    // Fresh online cache hits are normal live responses — never show a false "saved" warning bar.
    if (!state.stale) return null;
    // When offline, the sticky offline bar at the top of the screen already shows the timestamp.
    if (host.offline) return null;

    const when = shortClockTime(state.fetchedAt);
    const canRetry = state.canRetry !== false && !host.offline;

    return (
      <View
        accessibilityRole="alert"
        style={{
          backgroundColor: c.goldDark,
          borderColor: c.gold + "55",
          borderWidth: 1,
          borderRadius: 12,
          paddingHorizontal: 12,
          paddingVertical: 8,
          gap: 6,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ color: c.gold, fontSize: 12, fontWeight: "700", flex: 1 }}>
            {`Showing saved ${noun}${when ? ` from ${when}` : ""}`}
          </Text>
          {canRetry && queryId ? (
            <Button size="sm" tone="ghost" label="Refresh" onPress={() => host.retrySource(queryId)} />
          ) : null}
        </View>
      </View>
    );
  }

  const { title, tone } = titleForError(state, noun);
  const { body, details } = bodyForError(state, customErrorText);
  const when = (hasLastGood || state.status === "cached") && state.fetchedAt ? shortClockTime(state.fetchedAt) : "";
  const canRetry = state.canRetry !== false && !host.offline;
  const canFix = (state.canFixWithHelm || state.errorKind === "changed" || state.errorKind === "broken") && !host.offline;
  const canTell = Boolean(state.canTellOwner ?? host.isCompanyApp) && !host.offline;

  return (
    <Banner
      tone={tone}
      title={title}
      body={`${body}${when ? ` Showing what was there at ${when} below.` : ""}`}
      action={
        <View style={{ gap: 8 }}>
          <View style={s.actions}>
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
                tone="violet"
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
            <Text style={{ color: c.muted, fontSize: 11, lineHeight: 16 }}>
              {details}
            </Text>
          ) : null}
        </View>
      }
    />
  );
}
