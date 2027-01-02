import { z } from "zod";
import { HARNESS_LABEL, type AcpPreset } from "./acp";
import { AgentRunStatus, type ModelConfig, type ModelProvider } from "./agents";
import { ToolCall } from "./common";
import { MessageId, PodId, RunId, ThreadId } from "./ids";
import { SecretRequest } from "./secret-requests";

/**
 * A turn that outlives its computer.
 *
 * `agent_runs.pod_id` names the pod that works on a run, its owner. `agent_runs.epoch` grows when the run changes hands
 * or starts again, and the higher epoch wins everywhere. ONLY THE HUB DECIDES who works on a run; what pods tell each
 * other directly decides nothing. A pod beats to the Hub: that it is there, which runs it has, and what they did.
 *
 * The rules:
 * 1. The Hub gives a run to another pod that asks for it (a claim) when the owner said that it leaves, for then it has
 *    stopped everything, or when the Hub heard nothing of it for POD_SILENT_MS. A Hub that just started has heard
 *    nobody yet, so it waits that long first. Of two that ask, one gets it.
 * 2. An owner works only while the Hub answers it. OWNER_STOPS_MS after it sent the last beat that was answered (a
 *    goodbye is none), and whenever its computer slept or helmd was started again, it stops its processes where they
 *    are, until the Hub has answered and the newest ops are here. That is before rule 1 lets anybody else go on. A run
 *    that another pod sent waits for an answer that knows of it, too. The owner of Helm may say "go on here" instead.
 * 3. A pod stops for the Hub (`yields`) only once the Hub named another computer of this user. Until then, and when it
 *    leaves this Hub, it works on without answers; the Hub knows, and gives none of its runs away by silence. But who says
 *    goodbye in the middle of a turn has stopped, so the turn is free for whoever comes, also one that the Hub never
 *    heard of; that pod then waits for the Hub too, until it hears that it is still alone. A pod without a Hub never
 *    waits, and its turns never move. One that leaves a Hub which does not answer also says so in its op log: whoever
 *    hears of its later runs brings the Hub this as well.
 * 4. A claim is not a move: until the claimer works, the old owner is told to wait, not that it lost the run. A claimer
 *    that names the claim no longer in its next beat gives it back; one that falls silent is gone like any owner.
 *    What the Hub knows of pods and runs outlives a restart of it, for a pod that sleeps tells nothing again.
 * 5. A claim counts two epochs. What a pod does without asking counts one: "go on here", and sending its run to another
 *    pod. So when both happened apart, what the Hub gave stands above it.
 * 6. Every process that was stopped is continued or killed: it stays stopped only while one of its runs waits for rule 2.
 * 7. A run that no computer has yet is held by NOBODY, at epoch 1. The Hub gives it to whoever asks first, once it has
 *    listened for POD_SILENT_MS. Without a Hub nothing is held by NOBODY.
 *
 * What is left:
 * - Programs of a computer that wakes up may run for a moment before helmd has stopped them.
 * - What an owner did after its last beat arrived is in no checkpoint, and whoever goes on may do it again (`goOnNote`
 *   tells the agent so). If it was the end of the run, the chat has two endings.
 * - The owner of Helm says "go on here", or takes a computer off a Hub that does not answer. Until the Hub hears of that,
 *   it may still give that computer's turns away.
 * - A started run whose steps nobody else was told waits for its own computer: no other one can know how far it got.
 */

/** How often a pod beats while some run is going on, and while none is. */
export const RUN_BEAT_MS = 2_000;
export const IDLE_BEAT_MS = 10_000;
/** Silence after which a pod counts as gone. The limits below are fractions of it, so that they always fit each other. */
export const POD_SILENT_MS = 45_000;
/** Without an answer for this long, an owner stops: the rest is time to do so. */
export const OWNER_STOPS_MS = (POD_SILENT_MS * 2) / 3;
/** Longest pause between two tries to reach the Hub, and longest wait for its answer: a few fit in before OWNER_STOPS_MS. */
export const BEAT_RETRY_MS = POD_SILENT_MS / 9;
/** A timer that comes this late means that the computer slept (or the process was stopped). */
export const SLEEP_GAP_MS = 10_000;
/** What a claim adds to the epoch (rule 5). */
export const CLAIM_EPOCHS = 2;
/** A run that started this many times in a row without finishing a step is broken: it fails instead of going on again. */
export const MAX_RUN_STALLS = 5;
/** Per text and per tool value kept in a checkpoint, and for a whole checkpoint. */
export const CHECKPOINT_VALUE_CHARS = 8_000;
export const CHECKPOINT_MAX_CHARS = 1_000_000;
/** The largest beat the Hub reads. Checkpoints that do not fit wait for the next beat. */
export const RUN_BEAT_MAX_BYTES = 8 * 1024 * 1024;

/** `rev`: the checkpoint's `rev` when the step last changed. */
const stepBase = { id: z.string(), messageId: MessageId, rev: z.number().int().nonnegative() };
/** One thing a run did, in order. A later version of the same `id` replaces it (more text, a tool's result). */
export const RunStep = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), ...stepBase, text: z.string() }),
  /** `call.status` is "running" from before the tool starts until its result is known. */
  z.object({ kind: z.literal("tool"), ...stepBase, call: ToolCall }),
]);
export type RunStep = z.infer<typeof RunStep>;

export const RunCheckpoint = z.object({
  runId: RunId,
  threadId: ThreadId,
  podId: PodId,
  epoch: z.number().int().positive(),
  /** Grows with every change, so that "newer than rev" is all a reader has to ask. */
  rev: z.number().int().nonnegative(),
  /** When steps were last left out for being too much. A reader with an older `rev` needs all of it again. */
  base: z.number().int().nonnegative(),
  /** Not 0: only the steps that changed after this `rev` (`checkpointAfter`). */
  after: z.number().int().nonnegative(),
  steps: z.array(RunStep),
});
export type RunCheckpoint = z.infer<typeof RunCheckpoint>;

/** What a reader that has `rev` still needs of `c`. */
export const checkpointAfter = (c: RunCheckpoint, rev: number | undefined): RunCheckpoint =>
  rev === undefined || rev < c.base || rev === 0 ? c : { ...c, after: rev, steps: c.steps.filter((step) => step.rev > rev) };

/** `known` with the news of `c`. Undefined when `c` is not newer, or something between the two is missing. */
export function mergeCheckpoint(known: RunCheckpoint | undefined, c: RunCheckpoint): RunCheckpoint | undefined {
  const same = known?.epoch === c.epoch && known.podId === c.podId ? known : undefined;
  if (same && same.rev >= c.rev) return undefined;
  if (!c.after) return c;
  if (!same || same.rev < c.after) return undefined;
  const steps = new Map(same.steps.map((step) => [step.id, step]));
  for (const step of c.steps) steps.set(step.id, step);
  return { ...c, after: 0, steps: [...steps.values()] };
}

export const RunHolder = z.object({ runId: RunId, epoch: z.number().int().positive(), podId: PodId });
export type RunHolder = z.infer<typeof RunHolder>;
type RunHold = Pick<RunHolder, "epoch" | "podId">;

/** Names a hold in `have` and `got`. */
export const holdKey = (h: RunHolder): string => `${h.runId}:${h.epoch}:${h.podId}`;

/** A file of the synced Cloud folder as it is on one pod, before the Hub has it. */
export const UnsentFile = z.object({ path: z.string().max(1024), sizeBytes: z.number(), mtimeMs: z.number() });
export type UnsentFile = z.infer<typeof UnsentFile>;
export const MAX_UNSENT_FILES = 20;

/**
 * A form that an agent on one pod waits for, so that the owner can fill it in on any other. Only what is asked for
 * travels here. `key`: seal the answer with it (`sealAnswer` in helmd); only the pod that asks can open it.
 */
export const SecretAsk = z.object({ request: SecretRequest, key: z.string().max(200) })
  .refine((ask) => JSON.stringify(ask).length <= SECRET_ASK_MAX_CHARS, "too long");
export type SecretAsk = z.infer<typeof SecretAsk>;
export const SECRET_ASK_MAX_CHARS = 20_000;
export const MAX_SECRET_ASKS = 20;
/** What the owner filled in on another pod than `podId`, which asks. It is passed on until that pod no longer asks. */
export const SecretAnswer = z.object({ requestId: z.string().max(100), podId: PodId, sealed: z.string().max(200_000) });
export type SecretAnswer = z.infer<typeof SecretAnswer>;

export const RunBeatRequest = z.object({
  podId: PodId,
  podName: z.string().max(200).optional(),
  /** When this was sent, by the sender's clock; it only grows. A beat that arrives after a later one changes nothing. */
  sentAt: z.number(),
  /** Rule 3: this pod stops when the Hub does not answer, so the Hub may give its runs away. */
  yields: z.boolean(),
  /** Said once, right before the computer sleeps or helmd stops, when everything is stopped. */
  leaving: z.enum(["sleep", "shutdown"]).optional(),
  /** What changed in the checkpoints of its runs since the Hub last answered. */
  checkpoints: z.array(RunCheckpoint).max(100).default([]),
  /** Every run this pod has now. */
  working: z.array(z.object({ runId: RunId, epoch: z.number().int().positive() })).max(500).default([]),
  /** Runs that ended here since the Hub last answered. The ops that say so may come later than this. */
  ended: z.array(z.object({ runId: RunId, epoch: z.number().int().positive(), status: AgentRunStatus })).max(500).default([]),
  /** Runs this pod claims right now. Other claims of it that it does not work on are free again. */
  claims: z.array(RunId).max(500).default([]),
  /** Files of the Cloud folder that only this pod has in this version, the newest first. */
  unsent: z.array(UnsentFile).max(MAX_UNSENT_FILES).optional(),
  /** Forms that agents of this pod wait for. */
  asks: z.array(SecretAsk).max(MAX_SECRET_ASKS).optional(),
  /** For other pods. */
  answers: z.array(SecretAnswer).max(MAX_SECRET_ASKS).optional(),
  /** The `rev` this pod has of other pods' runs, by `holdKey`. The answer has what is newer; without this, no checkpoints. */
  have: z.record(z.string(), z.number()).optional(),
});
export type RunBeatRequest = z.infer<typeof RunBeatRequest>;

/** The last word the Hub has from a pod. */
export const PodWord = z.object({
  podId: PodId,
  name: z.string().optional(),
  silentMs: z.number().nonnegative(),
  leaving: z.boolean(),
  unsent: z.array(UnsentFile).optional(),
  asks: z.array(SecretAsk).optional(),
});
export type PodWord = z.infer<typeof PodWord>;

/** Instead of an answer: the Hub has a later beat of this pod, from this time, and did not count this one. */
export const RunBeatLate = z.object({ late: z.number() });
export type RunBeatLate = z.infer<typeof RunBeatLate>;

export const RunBeatResponse = z.object({
  pods: z.array(PodWord),
  /** How long the Hub listens without a break. It can say nothing about the time before. */
  listeningMs: z.number().nonnegative(),
  /** Rule 3: this user has other computers, which were there within the last week. */
  others: z.boolean(),
  /** Runs in `working` that somebody else has: stop them. Not `decided`: somebody claims it, so wait. */
  lost: z.array(RunHolder.extend({ decided: z.boolean() })),
  /** Other pods' checkpoints newer than `have`. */
  checkpoints: z.array(RunCheckpoint),
  /** The `rev` the Hub has of the sender's runs, by `holdKey`. */
  got: z.record(z.string(), z.number()),
  /** For the forms in the sender's `asks`. */
  answers: z.array(SecretAnswer).optional(),
  /** The newest op the Hub has from each pod: a pod that has older ones pulls at once, a pod that has newer ones pushes. */
  opsCursor: z.record(z.string(), z.number()),
});
export type RunBeatResponse = z.infer<typeof RunBeatResponse>;

/** The pod asks for the run, as it is from then on: CLAIM_EPOCHS above `from`, the hold that it takes for gone or its own. */
export const RunClaimRequest = RunHolder.extend({
  sentAt: z.number(),
  from: z.object({ epoch: z.number().int().positive(), podId: PodId }),
});
export type RunClaimRequest = z.infer<typeof RunClaimRequest>;
export const RunClaimResponse = z.object({
  ok: z.boolean(),
  /** Who has the run or claims it, after this. */
  holder: RunHolder,
  /** Rule 3: its computer works on without the Hub, so nobody gets the run before that computer was heard again. */
  keeps: z.literal(true).optional(),
});
export type RunClaimResponse = z.infer<typeof RunClaimResponse>;

/** Hub: `POST` with the user's key. */
export const HUB_RUN_BEAT_PATH = "/api/sync/runs/beat";
export const HUB_RUN_CLAIM_PATH = "/api/sync/runs/claim";

/** Followed by a pod id: that pod left its Hub (rule 3). Synced setting, which the Hub reads in the op of that pod. */
export const RUN_HUB_LEFT_PREFIX = "run_hub_left.";

/** Which computer takes a turn. Synced setting. */
export const RUN_PLACEMENT_SETTING_KEY = "run_placement";
export const RunPlacement = z.object({
  /**
   * Computers in the owner's order, for a new message in a chat set to Auto and for taking over. "here" is the one
   * the message was sent on. A pod that is not listed comes last.
   */
  order: z.array(z.union([z.literal("here"), PodId])).default(["here"]),
  /** Computers that run no agents: a turn goes past them, also one of a chat that was started there. */
  off: z.array(PodId).default([]),
});
export type RunPlacement = z.infer<typeof RunPlacement>;
export type RunPlacementInput = z.input<typeof RunPlacement>;

/** A computer for lists: also one that only the Hub connects, which is no `PodNode` here. `off`: it runs no agents. `alwaysOn`: a container in the cloud. */
export const RunComputer = z.object({ podId: PodId, online: z.boolean(), off: z.literal(true).optional(), alwaysOn: z.literal(true).optional() });
export type RunComputer = z.infer<typeof RunComputer>;

/** Whether hold `a` stands above hold `b`: by epoch. The pod id settles what should not happen, two with the same epoch. */
export const outranks = (a: RunHold, b: RunHold): boolean => a.epoch > b.epoch || (a.epoch === b.epoch && a.podId > b.podId);
export const sameHold = (a: RunHold, b: RunHold): boolean => a.epoch === b.epoch && a.podId === b.podId;

/**
 * The first pod of `online` in the owner's order. Pods the order does not name come last, those of `alwaysOn` before the
 * others, each by id, so all pods agree. `here` is left out for what nobody wrote on a computer: a trigger, the phone.
 * Undefined when none of them runs agents.
 */
export function pickPod({ order, off }: RunPlacement, online: readonly string[], here?: string, alwaysOn: readonly string[] = []): string | undefined {
  const on = online.filter((p) => !off.some((podId) => podId === p)).sort();
  return order.map((p) => (p === "here" ? here : p)).find((p) => !!p && on.includes(p)) ?? on.find((p) => alwaysOn.includes(p)) ?? on[0];
}

/** Plain-English name of each direct API provider for chat notices and wait text. */
export const PROVIDER_LABEL: Readonly<Record<Exclude<ModelProvider, "acp">, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Gemini",
  openrouter: "OpenRouter",
  "openai-compatible": "OpenAI-compatible",
};

/** Plain-English name of what a role's model config needs on a computer. */
export function modelConfigLabel(config: Pick<ModelConfig, "provider" | "acpPreset" | "acpCommand">): string | undefined {
  if (config.provider !== "acp") return PROVIDER_LABEL[config.provider];
  if (config.acpCommand) {
    const base = config.acpCommand.split(/[\\/]/).pop()?.trim();
    return base || config.acpCommand;
  }
  const preset: AcpPreset | undefined = config.acpPreset;
  return preset && preset !== "custom" ? HARNESS_LABEL[preset] : undefined;
}

/** Shared words for a turn that waits for the Hub, waits for an offline computer, waits for any able computer, or moved between computers. */
export const RUN_CHECKING_TEXT = "Waiting for Helm Hub…";
export const RUN_CHECKING_WHY = "While it does not answer, another computer may have gone on with this.";
export const runWaitingText = (computer: string): string => `Waiting for ${computer}`;
export function runWaitingForComputer(
  config?: Pick<ModelConfig, "provider" | "acpPreset" | "acpCommand" | "acpCwd" | "acpArgs" | "baseUrl" | "apiKeyEnvOrRef">,
): { text: string; why: string } {
  const label = config ? modelConfigLabel(config) : undefined;
  const noStandIn = Boolean(
    config && (
      (config.provider === "acp" && (Boolean(config.acpCommand) || (config.acpPreset ?? "custom") === "custom" || Boolean(config.acpArgs?.length)))
      || config.provider === "openai-compatible"
      || Boolean(config.baseUrl)
    ),
  );
  if (label && config?.acpCwd) {
    return {
      text: `Waits for a computer with ${label} and its folder`,
      why: `No online computer has ${label} and ${config.acpCwd}.`,
    };
  }
  if (label) {
    return {
      text: `Waits for a computer with ${label}`,
      why: noStandIn
        ? `No online computer has ${label} ready to run.`
        : `No online computer has ${label} or another signed-in AI ready to run.`,
    };
  }
  return {
    text: "Waits for a computer with a signed-in AI",
    why: "No online computer with a signed-in AI is available yet.",
  };
}
/** Maximum length for a computer, phone, or person display name used in notes and prompts. */
export const MAX_DISPLAY_NAME_CHARS = 60;

/**
 * Sanitize untrusted display names (computer, phone, or person) as single-line plain data:
 * replaces line breaks/tabs with spaces, strips ASCII/C1 control characters and Unicode line separators,
 * collapses runs of whitespace, and clamps to `maxChars` (default 60).
 */
export function sanitizeDisplayName(raw: string | undefined, maxChars = MAX_DISPLAY_NAME_CHARS): string {
  if (!raw) return "";
  const cleaned = raw
    .replace(/[\r\n\t\u0085\u2028\u2029]+/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars).trimEnd() : cleaned;
}

/**
 * Sanitize an external error string for human display only (single line, no control characters, bounded).
 * Never interpolate Hub or vendor error text into an LLM prompt.
 */
export function sanitizeInlineError(raw: string | undefined, maxChars = 200): string {
  return sanitizeDisplayName(raw, maxChars);
}

/**
 * Fixed Helm-authored sentence shown to later models in place of `helm-continuity` display notes,
 * so untrusted computer names and Hub/vendor error text never enter a prompt.
 */
export const CONTINUITY_MODEL_NOTE =
  "An earlier turn in this chat was answered by another computer or stand-in AI because the usual one was unavailable.";

export const runMovedText = ({ from, to, back }: { from?: string; to?: string; back: boolean }): string =>
  back ? `Back on ${to}` : `Went on on ${to} after ${from} went offline. Something may be left over on ${from}.`;
