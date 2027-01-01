import { useState } from "react";
import { Text, View } from "react-native";
import type { AppConnectionMatch, AppSourceState, ComponentId, QueryId } from "@helm/protocol";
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

function bodyForError(state: AppSourceState, customErrorText?: string): string {
  const base = state.errorMessage?.trim() || customErrorText?.trim();
  if (state.errorKind === "not_signed_in") {
    return base || "Sign in to your account to view this.";
  }
  if (state.errorKind === "not_allowed") {
    return base || "Your account can't open this right now. Ask your admin if you need access.";
  }
  if (state.errorKind === "server_away") {
    return base || "The service isn't answering right now. Try again in a moment.";
  }
  if (state.errorKind === "too_slow") {
    return base || "It timed out before finishing. Try again or narrow your filters.";
  }
  if (state.errorKind === "changed") {
    const diff = state.schemaDiff?.trim();
    return diff
      ? `${base ? `${base} ` : ""}(${diff})`
      : base || "The service changed what it expects. Helm can fix this part for you.";
  }
  return base || "Something went wrong while loading this part.";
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

  if (state.status === "ok") return null;

  if (state.status === "cached") {
    const hasRefreshError = Boolean(state.errorKind || state.errorMessage);
    // Fresh online cache hits are normal live responses — never show a false "saved" warning bar.
    if (!hasRefreshError && !state.stale) return null;
    // When offline, the sticky offline bar at the top of the screen already shows the timestamp.
    if (host.offline && !hasRefreshError) return null;

    const when = shortClockTime(state.fetchedAt);
    const canRetry = state.canRetry !== false && !host.offline;
    const canFix = (state.canFixWithHelm || state.errorKind === "changed" || state.errorKind === "broken") && !host.offline;
    const canTell = Boolean(state.canTellOwner ?? host.isCompanyApp) && !host.offline;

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
            {hasRefreshError
              ? `Couldn't refresh · showing data${when ? ` from ${when}` : ""}`
              : `Showing saved ${noun}${when ? ` from ${when}` : ""}`}
          </Text>
          {!hasRefreshError && canRetry && queryId ? (
            <Button size="sm" tone="ghost" label="Refresh" onPress={() => host.retrySource(queryId)} />
          ) : null}
        </View>
        {hasRefreshError ? (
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
                    detail: state.errorMessage ?? `Couldn't refresh ${noun}`,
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
                    title: `Couldn't refresh ${noun}`,
                    detail: state.errorMessage,
                  });
                }}
              />
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }

  const { title, tone } = titleForError(state, noun);
  const body = bodyForError(state, customErrorText);
  const when = hasLastGood && state.fetchedAt ? shortClockTime(state.fetchedAt) : "";
  const canRetry = state.canRetry !== false && !host.offline;
  const canFix = (state.canFixWithHelm || state.errorKind === "changed" || state.errorKind === "broken") && !host.offline;
  const canTell = Boolean(state.canTellOwner ?? host.isCompanyApp) && !host.offline;

  return (
    <Banner
      tone={tone}
      title={title}
      body={`${body}${when ? ` Showing what was there at ${when} below.` : ""}`}
      action={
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
        </View>
      }
    />
  );
}
