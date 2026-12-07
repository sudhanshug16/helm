import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { BoundaryProposal, DecisionRequest, DecisionResolution } from "@helm/protocol";
import { Button, ConnectPodCard, Feedback, Panel, Screen, ui } from "../../src/components/ui";
import { errorText, useHelm } from "../../src/lib/helm";

const decisionQuery = { status: ["pending" as const], limit: 50 };
const proposalQuery = { status: "pending" as const, limit: 50 };

export default function Inbox() {
  const { pod, connection, refresh } = useHelm("decision memory");
  const live = connection.state === "online";
  const [decisions, setDecisions] = useState<DecisionRequest[]>([]);
  const [proposals, setProposals] = useState<BoundaryProposal[]>([]);
  const [busy, setBusy] = useState(false);
  const [loadedRevision, setLoadedRevision] = useState(-1);
  const ready = loadedRevision === connection.revision;
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const cachedDecisions = live ? undefined : pod.cached("decisions.list", decisionQuery)?.items;
  const cachedProposals = live ? undefined : pod.cached("memory.proposals.list", proposalQuery)?.items;
  const pending = ready ? decisions : cachedDecisions ?? [];
  const learned = ready ? proposals : cachedProposals ?? [];
  const decision = pending[0];
  const proposal = decision ? undefined : learned[0];

  useEffect(() => {
    if (!live) return;
    let active = true;
    void Promise.all([
      pod.rpc("decisions.list", decisionQuery),
      pod.rpc("memory.proposals.list", proposalQuery),
    ]).then(([requests, suggestions]) => {
      if (!active) return;
      setDecisions(requests.items);
      setProposals(suggestions.items);
      setLoadedRevision(connection.revision);
    }).catch((error) => {
      if (active) setFeedback({ text: errorText(error), error: true });
    });
    return () => { active = false; };
  }, [connection.revision, live, pod, refresh]);

  async function resolve(resolution: DecisionResolution) {
    if (!live || !decision || busy) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      await pod.rpc("decisions.resolve", { id: decision.id, resolution });
      setDecisions((items) => items.filter((item) => item.id !== decision.id));
      setFeedback({ text: resolution.kind === "deny" ? "Request denied" : resolution.kind === "approve_once" ? "Approved once" : "Allowance created" });
    } catch (error) {
      setFeedback({ text: errorText(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  async function resolveProposal(approve: boolean) {
    if (!live || !proposal || busy) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      await pod.rpc("memory.proposals.resolve", { id: proposal.id, approve });
      setProposals((items) => items.filter((item) => item.id !== proposal.id));
      setFeedback({ text: approve ? "Boundary approved" : "Proposal dismissed" });
    } catch (error) {
      setFeedback({ text: errorText(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  if (!live && cachedDecisions === undefined && cachedProposals === undefined) {
    return <Screen title="Decision Inbox" badge="Offline"><ConnectPodCard /></Screen>;
  }

  const emptyTitle = ready || cachedDecisions !== undefined
    ? "No pending decisions"
    : live ? "Loading decisions…" : "No cached decisions";

  return (
    <Screen title="Decision Inbox" badge={live ? "Live" : "Cached"}>
      {decision && (
        <Panel>
          <View style={ui.spread}>
            <Text style={ui.mono}>{decision.requesterName}</Text>
            <Text style={ui.muted}>{pending.length} pending</Text>
          </View>
          <Text style={ui.subheading}>{decision.summary}</Text>
          <Text style={ui.muted}>{decision.actionTool} · {decision.actionTarget}</Text>
          {Object.keys(decision.previewPayload).length > 0 && (
            <Text style={ui.mono} selectable>{JSON.stringify(decision.previewPayload, null, 2).slice(0, 1_500)}</Text>
          )}
          {live && (
            <View style={ui.stack}>
              <Button label="Approve Once" tone="primary" disabled={busy} onPress={() => void resolve({ kind: "approve_once" })} />
              <Button label="Create Allowance" disabled={busy || /[*?{}]/.test(decision.actionTarget + decision.actionTool)}
                onPress={() => void resolve({ kind: "approve_allowance", allowance: { toolPattern: decision.actionTool, targetPattern: decision.actionTarget, requesterMatch: { requesterType: decision.requesterType } } })} />
              <Button label="Deny" tone="danger" disabled={busy} onPress={() => void resolve({ kind: "deny" })} />
            </View>
          )}
        </Panel>
      )}
      {proposal && (
        <Panel title="Boundary Learner">
          <Text style={ui.body}>{proposal.title}</Text>
          <Text style={ui.muted}>{proposal.rationale}</Text>
          <Text style={ui.mono}>{proposal.proposedRule}</Text>
          {live && (
            <View style={ui.actions}>
              <Button label="Approve boundary" tone="primary" disabled={busy} onPress={() => void resolveProposal(true)} />
              <Button label="Dismiss" disabled={busy} onPress={() => void resolveProposal(false)} />
            </View>
          )}
        </Panel>
      )}
      {!decision && !proposal && (!live || ready || !feedback?.error) && <Panel title={emptyTitle} />}
      <Feedback {...feedback} />
    </Screen>
  );
}
