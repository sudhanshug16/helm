import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { HabitStance, UserHabit } from "@helm/protocol";
import { Button, ConnectPodCard, Feedback, Panel, Screen, ui } from "../../src/components/ui";
import { errorText, useHelm } from "../../src/lib/helm";

const habitQuery = { includeArchived: false };

/** "Always ask before email send on *@bigcorp.com" / "Go ahead and git force push on feat/* without asking". */
function habitSentence(h: Pick<UserHabit, "actionKey" | "targetPattern" | "stance" | "contextSummary">): string {
  if (h.contextSummary) return h.contextSummary;
  const action = h.actionKey.replace(/[._]+/g, " ");
  const target = h.targetPattern === "*" ? "anywhere" : `on ${h.targetPattern}`;
  return h.stance === "allow" ? `Go ahead and ${action} ${target} without asking` : `Always ask before ${action} ${target}`;
}

/**
 * Inbox: high-impact actions are confirmed in plain chat (there are no approval cards), so this tab shows
 * what Helm may do without asking — learned and owner-created habits — with an Allow / Always ask switch.
 */
export default function Inbox() {
  const { pod, connection, refresh } = useHelm("habit");
  const live = connection.state === "online";
  const [habits, setHabits] = useState<UserHabit[]>([]);
  const [busy, setBusy] = useState(false);
  const [loadedRevision, setLoadedRevision] = useState(-1);
  const ready = loadedRevision === connection.revision;
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const cached = live ? undefined : pod.cached("habits.list", habitQuery)?.habits;
  const shown = (ready ? habits : cached ?? []).slice().sort((a, b) => Number(b.stance === "always_ask") - Number(a.stance === "always_ask"));

  useEffect(() => {
    if (!live) return;
    let active = true;
    void pod.rpc("habits.list", habitQuery).then((result) => {
      if (!active) return;
      setHabits(result.habits);
      setLoadedRevision(connection.revision);
    }).catch((error) => {
      if (active) setFeedback({ text: errorText(error), error: true });
    });
    return () => { active = false; };
  }, [connection.revision, live, pod, refresh]);

  async function setStance(habit: UserHabit, stance: HabitStance) {
    if (!live || busy || habit.stance === stance) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      const { habit: next } = await pod.rpc("habits.setStance", { id: habit.id, stance });
      setHabits((items) => items.map((item) => (item.id === next.id ? next : item)));
      setFeedback({ text: stance === "always_ask" ? "Helm will always ask first" : "Allowed without asking" });
    } catch (error) {
      setFeedback({ text: errorText(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  if (!live && cached === undefined) {
    return <Screen title="Inbox" badge="Offline"><ConnectPodCard /></Screen>;
  }

  return (
    <Screen title="Inbox" badge={live ? "Live" : "Cached"}>
      <Panel title="Asked in chat">
        <Text style={ui.muted}>Before sending messages, posting, merging, force-pushing, deleting or paying, Helm asks you in the chat. Reply “yes” to go ahead.</Text>
      </Panel>
      <Panel title={shown.length ? "Habits" : ready || cached !== undefined ? "No habits yet" : "Loading habits…"}>
        {shown.map((habit) => (
          <View key={habit.id} style={ui.stack}>
            <Text style={ui.subheading}>{habitSentence(habit)}</Text>
            <Text style={ui.mono}>{habit.actionKey} · {habit.targetPattern}</Text>
            {live && (
              <View style={ui.spread}>
                <Button label="Allow" tone={habit.stance === "allow" ? "primary" : undefined} disabled={busy} onPress={() => void setStance(habit, "allow")} />
                <Button label="Always ask" tone={habit.stance === "always_ask" ? "danger" : undefined} disabled={busy} onPress={() => void setStance(habit, "always_ask")} />
              </View>
            )}
          </View>
        ))}
      </Panel>
      <Feedback {...feedback} />
    </Screen>
  );
}
