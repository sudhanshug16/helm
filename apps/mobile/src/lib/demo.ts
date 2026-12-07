import { BoundaryProposal, DecisionRequest, Task, DEFAULT_ROLE_PACKS } from "@helm/protocol";

const at = "2026-12-07T10:00:00.000Z";
const tail = (n: number) => String(n).padStart(26, "0");

export const demoRoles = DEFAULT_ROLE_PACKS.map((role, i) => ({
  id: `agt_${tail(i + 1)}` as const,
  name: role.name,
  description: role.description,
}));

export const demoDecisions = [
  DecisionRequest.parse({
    id: `dec_${tail(1)}`, roleId: demoRoles[1]?.id, requesterType: "agent", requesterName: "Builder",
    actionTool: "github.create_pr", actionTarget: "helm/companion", actionDigest: "demo-open-helm-pr",
    riskClass: "external_comms", summary: "Open the companion app pull request",
    previewPayload: { repository: "helm/companion", branch: "feature/mobile-companion" },
    createdAt: at,
  }),
];

export const demoProposals = [
  BoundaryProposal.parse({
    id: `prop_${tail(1)}`, title: "Let Builder update task notes",
    rationale: "You approved the same task-note action on three previous runs.",
    proposedRule: "Allow Builder to update task notes on tasks assigned to Builder.",
    createdAt: at,
  }),
];

export const demoTasks = [
  ["Review companion app pull request", "needs_decision", "engineering", "high"],
  ["Refresh the weekly operations brief", "working", "ops", "normal"],
  ["Wire the approval inbox to the pod", "ready", "engineering", "normal"],
].map(([title, status, domain, priority], index) => Task.parse({
  id: `task_${tail(index + 1)}`, key: `T-${index + 12}`, title, status, domain, priority, createdBy: "demo",
  createdAt: at, updatedAt: at,
}));
