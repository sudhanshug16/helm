import { badRequest, type HelmCore } from "@helm/core";
import { checkWhen, sanitizeDisplayName, whenInWords, type PodId, type RunOn, type TriggerDraft, type When } from "@helm/protocol";
import { z } from "zod";
import type { AgentRuntime } from "../agents/runtime";
import { momentOf } from "../agents/trigger-tools";

const DraftResponse = z.object({
  name: z.string().trim().min(1).max(120),
  say: z.string().trim().max(16_000),
  kind: z.enum(["repeat", "once", "event"]),
  cron: z.string().optional(),
  at: z.string().optional(),
  timezone: z.string().optional(),
  topic: z.string().optional(),
  about: z.array(z.string()).optional(),
  computer: z.string().nullable().optional(),
  only: z.boolean().optional(),
});

function validTimezone(raw: string | undefined, fallback: string): string {
  const candidate = raw?.trim();
  if (candidate) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: candidate });
      return candidate;
    } catch { /* fall through */ }
  }
  return fallback;
}

/**
 * Turn a plain-English schedule request ("Every Friday at 4pm send me a summary of finished tasks")
 * into a validated {@link TriggerDraft} using Helm's canonical {@link AgentRuntime.complete}.
 */
export async function draftScheduleFromWords(
  deps: { core: HelmCore; runtime: AgentRuntime },
  input: { prompt: string; timezone?: string },
): Promise<TriggerDraft> {
  const { core, runtime } = deps;
  const now = core.clock();
  const tz = validTimezone(input.timezone, core.ownerTimezone());
  const computers = core.listPods().computers.map(({ podId, online }) => ({
    id: podId,
    name: sanitizeDisplayName(core.podName(podId)) || podId,
    online,
    isThis: podId === core.podId,
  }));
  const computerLines = computers.length
    ? computers.map((c) => `- ${c.name} (${c.isThis ? "this computer" : c.online ? "online" : "offline"})`).join("\n")
    : "- this computer";

  const system = [
    "Convert the user's plain-English request into a Helm schedule JSON object matching the schema.",
    `Current UTC time: ${now.toISOString()}`,
    `User's timezone: ${tz}`,
    `User's computers:\n${computerLines}`,
    "Rules:",
    "- name: short human title (2-6 words), e.g. 'Friday task summary'.",
    "- say: clear instruction of what Helm should do when the schedule triggers.",
    "- kind: 'repeat' (recurring with 5-field cron in `cron`), 'once' (one-time reminder with local ISO time YYYY-MM-DDTHH:MM in `at`), or 'event' (with `topic` like slack.mention, github.pull_request.merged, helm.run.failed, helm.task.blocked, and optional `about` filters).",
    "- timezone: IANA timezone (default to the user's timezone above).",
    "- computer: only set if the user named a specific computer (use its exact name or 'this'); otherwise omit or null.",
    "- Output ONLY the JSON object.",
  ].join("\n");

  const result = await runtime.complete({
    purpose: "schedule_draft",
    system,
    user: input.prompt,
    schema: DraftResponse,
    timeoutMs: 25_000,
  });

  const parsed = result.json;
  if (!parsed) throw badRequest("Could not understand the schedule. Try naming what should happen and when.");
  const effectiveTz = validTimezone(parsed.timezone, tz);

  let when: When;
  if (parsed.kind === "repeat") {
    const cron = parsed.cron?.trim();
    if (!cron) throw badRequest("Could not understand when this should repeat. Try naming a day and time.");
    when = { kind: "repeat", cron, timezone: effectiveTz };
  } else if (parsed.kind === "once") {
    const rawAt = parsed.at?.trim().replace(" ", "T");
    if (!rawAt) throw badRequest("Could not understand the date and time for this reminder.");
    const hasOffset = /(Z|[+-]\d\d:\d\d)$/.test(rawAt);
    const iso = hasOffset ? new Date(rawAt).toISOString() : momentOf(rawAt, effectiveTz);
    when = { kind: "once", at: iso, timezone: effectiveTz };
  } else {
    const topic = parsed.topic?.trim();
    if (!topic) throw badRequest("Could not understand which event should trigger this.");
    when = { kind: "event", topic, about: (parsed.about ?? []).map((s) => s.trim()).filter(Boolean) };
  }

  const problem = checkWhen(when, now);
  if (problem) throw badRequest(problem);

  let runOn: RunOn | undefined;
  if (parsed.computer?.trim()) {
    const wanted = parsed.computer.trim().toLowerCase();
    const matched = wanted === "this" || wanted === "this computer"
      ? core.podId
      : computers.find((c) => c.name.toLowerCase() === wanted || c.id.toLowerCase() === wanted)?.id;
    if (matched) runOn = { podId: matched as PodId, only: parsed.only ?? true };
  }

  const say = parsed.say.trim() || (when.kind === "event" ? "" : input.prompt.trim());
  return {
    name: parsed.name.trim().slice(0, 120),
    when,
    say,
    inWords: whenInWords(when),
    ...(runOn && { runOn }),
  };
}
