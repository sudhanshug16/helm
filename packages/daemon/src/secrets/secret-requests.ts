import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmError, type HelmCore } from "@helm/core";
import { MAX_SECRET_ASKS, SecretAnswer, SecretAsk, SecretRequest, type AgentRun, type PodId, type SecretRequestStatus, type ThreadId } from "@helm/protocol";
import { z } from "zod";
import type { SecretStore } from "../secrets";
import type { EventHub } from "../stream/event-hub";
import { waitingNoticeForRequest } from "../stream/notices";
import { errorMessage, type Logger } from "../util/log";
import { untilStored } from "../util/until-stored";
import { AnswerKeys, sealAnswer } from "./seal";

const TTL = 30 * 60_000;
const DEFERRED_TTL = 24 * 60 * 60_000;
const MAX_RECENT = 200;

type FieldResult = { kind: "value"; value: string } | { kind: "secretRef"; ref: string; secretName: string } | { kind: "file"; path: string };
type RequestResult =
  | { status: "submitted"; delivery: SecretRequest["delivery"]; results: Record<string, FieldResult> }
  | { status: "cancelled"; delivery: SecretRequest["delivery"]; reason: string };

type RequestInput = Omit<z.input<typeof SecretRequest>, "id" | "status" | "createdAt" | "resolvedAt">;

interface Waiter {
  /** The run that asked, as it was then. */
  run?: AgentRun;
  finish(result: RequestResult): void;
}

/** What is inside of a `SecretAnswer`. */
const Answer = z.union([z.object({ values: z.record(z.string(), z.string()) }), z.object({ cancel: z.string() })]);
type Answer = z.infer<typeof Answer>;

/** `id` of the pod that asks, and what it asks. */
export interface ForeignAsk { podId: PodId; ask: SecretAsk }

/**
 * The forms that agents wait for. Those of this pod's agents live here, and the values stay on this pod. The owner can
 * fill in the forms of other pods here as well (`setForeign`): then the values go there, sealed for that pod.
 */
export class SecretRequestManager {
  private readonly requests = new Map<string, SecretRequest>();
  private readonly waiters = new Map<string, Waiter>();
  private readonly files = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly keys = new AnswerKeys();
  /** What agents on other pods ask, and what the owner answered here, until that pod has it. */
  private readonly foreign = new Map<string, ForeignAsk & { answer?: SecretAnswer }>();
  private stopped = false;
  /** Called when there is something new to tell other pods. */
  onNews: () => void = () => undefined;

  constructor(
    private readonly core: HelmCore,
    private readonly secrets: SecretStore,
    private readonly hub: EventHub,
    private readonly logger: Logger,
  ) {
    // Another computer went on with the run, or it started again: it asks again there.
    this.unsubscribe = core.subscribe((event) => {
      if (event.type !== "run.started" && event.type !== "run.updated") return;
      for (const [id, { run }] of this.waiters) {
        if (run?.id === event.run.id && !this.holds(run)) this.cancel(id, "The run went on elsewhere.");
      }
    });
  }

  private readonly unsubscribe: () => void;

  private holds(run: AgentRun): boolean {
    const now = this.core.runs.get(run.id);
    return now?.podId === run.podId && now.epoch === run.epoch;
  }

  list({ status, threadId }: { status?: SecretRequestStatus[]; threadId?: ThreadId } = {}): SecretRequest[] {
    const foreign = [...this.foreign.values()].flatMap(({ ask, answer }) => (answer ? [] : [ask.request]));
    return [...foreign, ...[...this.requests.values()].reverse()].filter((request) =>
      (!status || status.includes(request.status)) && (!threadId || request.threadId === threadId));
  }

  async createAndWait(input: RequestInput, signal?: AbortSignal): Promise<RequestResult> {
    const now = this.core.clock();
    const requestedExpiry = input.expiresAt ? Date.parse(input.expiresAt) : now.getTime() + TTL;
    const expiry = Math.min(requestedExpiry, now.getTime() + TTL);
    const request = SecretRequest.parse({
      ...input,
      id: `sreq_${crypto.randomUUID()}`,
      status: "pending",
      createdAt: now.toISOString(),
      expiresAt: Number.isFinite(expiry) ? new Date(expiry).toISOString() : input.expiresAt,
    });
    if (request.url && !["https:", "http:"].includes(new URL(request.url).protocol)) {
      throw new HelmError("bad_request", "The setup link must use HTTPS or HTTP.");
    }
    const keys = request.fields.filter((field) => field.secret).map((field) => field.secretName ?? field.name);
    if (new Set(request.fields.map((field) => field.name)).size !== request.fields.length ||
        (request.delivery === "secretRef" && new Set(keys).size !== keys.length)) {
      throw new HelmError("bad_request", "Field names and secret reference names must be unique.");
    }
    const cancelled = (reason: string): RequestResult => ({ status: "cancelled", delivery: request.delivery, reason });
    if (this.stopped || signal?.aborted) return cancelled("The run was cancelled.");
    const delay = expiry - now.getTime();
    if (delay <= 0) return cancelled("The secret request expired.");

    const run = request.runId ? this.core.runs.get(request.runId) : undefined;
    if (request.runId && run?.status !== "running") {
      throw new HelmError("conflict", "The run must be running to request secret input.");
    }
    if (run) this.core.updateRunStatus(run.id, "waiting_input", { summary: `Waiting for secret input: ${request.title}`.slice(0, 300) });
    return new Promise((resolve) => {
      const abort = () => this.resolve(request, "cancelled", cancelled("The run was cancelled."));
      const timer = setTimeout(() => this.resolve(request, "expired", cancelled("The secret request expired.")), delay);
      timer.unref();
      this.requests.set(request.id, request);
      this.waiters.set(request.id, {
        run,
        finish: (result) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          // What waits gets its answer also when this can't be stored.
          if (run) void untilStored(() => {
            if (this.holds(run) && this.core.runs.get(run.id)?.status === "waiting_input") {
              this.core.updateRunStatus(run.id, "running", { epoch: run.epoch, summary: run.summary ?? "" });
            }
          }, () => !this.stopped);
          resolve(result);
        },
      });
      signal?.addEventListener("abort", abort, { once: true });
      this.hub.publish({ type: "secret_request.created", request, noticeText: waitingNoticeForRequest(this.core, request) });
      this.onNews();
      if (signal?.aborted) abort();
    });
  }

  /**
   * Show a non-blocking confirmation card that stays answerable after the current turn moves on
   * or finishes. Invokes `onResolved` once when the person submits, cancels, or the card expires.
   */
  createDeferred(input: RequestInput, onResolved: (result: RequestResult) => void): SecretRequest {
    const now = this.core.clock();
    const requestedExpiry = input.expiresAt ? Date.parse(input.expiresAt) : now.getTime() + DEFERRED_TTL;
    const expiry = Math.min(requestedExpiry, now.getTime() + DEFERRED_TTL);
    const request = SecretRequest.parse({
      ...input,
      id: `sreq_${crypto.randomUUID()}`,
      status: "pending",
      createdAt: now.toISOString(),
      expiresAt: Number.isFinite(expiry) ? new Date(expiry).toISOString() : input.expiresAt,
    });
    if (request.url && !["https:", "http:"].includes(new URL(request.url).protocol)) {
      throw new HelmError("bad_request", "The setup link must use HTTPS or HTTP.");
    }
    const keys = request.fields.filter((field) => field.secret).map((field) => field.secretName ?? field.name);
    if (new Set(request.fields.map((field) => field.name)).size !== request.fields.length ||
        (request.delivery === "secretRef" && new Set(keys).size !== keys.length)) {
      throw new HelmError("bad_request", "Field names and secret reference names must be unique.");
    }
    const delay = expiry - now.getTime();
    if (this.stopped || delay <= 0) {
      throw new HelmError("conflict", this.stopped ? "The daemon is stopping." : "The confirmation card expired.");
    }
    let finished = false;
    const timer = setTimeout(
      () => this.resolve(request, "expired", { status: "cancelled", delivery: request.delivery, reason: "The confirmation card expired." }),
      delay,
    );
    timer.unref();
    this.requests.set(request.id, request);
    this.waiters.set(request.id, {
      run: undefined,
      finish: (result) => {
        clearTimeout(timer);
        if (finished) return;
        finished = true;
        onResolved(result);
      },
    });
    this.hub.publish({ type: "secret_request.created", request, noticeText: waitingNoticeForRequest(this.core, request) });
    this.onNews();
    return request;
  }

  /* ------------------------------- other pods ------------------------------- */

  /** What this pod's agents wait for, for the others. */
  asks(): SecretAsk[] {
    return [...this.waiters.keys()].flatMap((id) => SecretAsk.safeParse({ request: this.requests.get(id), key: this.keys.key }).data ?? []).slice(-MAX_SECRET_ASKS);
  }

  /** What was filled in here for other pods, and did not arrive there yet. */
  answers(): SecretAnswer[] {
    return [...this.foreign.values()].flatMap(({ answer }) => answer ?? []).slice(-MAX_SECRET_ASKS);
  }

  /**
   * Everything that agents on other pods ask now, and the pods (`heard`) that this is known of. An answer that was filled
   * in here waits for a pod that nobody hears just now: only that pod can say that it no longer asks.
   */
  setForeign(asks: readonly ForeignAsk[], heard: ReadonlySet<PodId>): void {
    const now = new Map(asks.filter(({ ask }) => !this.requests.has(ask.request.id)).map((a) => [a.ask.request.id, a]));
    for (const [id, { podId, ask, answer }] of this.foreign) {
      if (now.has(id) || (answer && !heard.has(podId) && !this.expired(ask.request))) continue;
      this.foreign.delete(id);
      if (!answer) this.hub.publish({ type: "secret_request.resolved", request: { ...ask.request, status: "cancelled", resolvedAt: this.core.clock().toISOString() } });
    }
    for (const [id, a] of now) {
      if (this.foreign.has(id)) continue;
      this.foreign.set(id, a);
      this.hub.publish({ type: "secret_request.created", request: a.ask.request, noticeText: waitingNoticeForRequest(this.core, a.ask.request) });
    }
  }

  /** The owner filled in a form of this pod somewhere else. It comes again until `asks` no longer has the form. */
  receive({ requestId, sealed }: SecretAnswer): void {
    if (!this.waiters.has(requestId)) return;
    try {
      const answer = Answer.parse(this.keys.open(requestId, sealed));
      if ("cancel" in answer) this.cancel(requestId, answer.cancel);
      else this.submit(requestId, answer.values);
    } catch (e) {
      this.logger.warn("an answer to a secret request could not be used", { requestId, error: e instanceof z.ZodError ? "unreadable" : errorMessage(e) });
    }
  }

  private expired({ expiresAt }: SecretRequest): boolean {
    return !!expiresAt && Date.parse(expiresAt) <= this.core.clock().getTime();
  }

  private sendAnswer({ podId, ask }: ForeignAsk, status: "submitted" | "cancelled", answer: Answer): SecretRequest {
    const { request, key } = ask;
    const sealed = SecretAnswer.safeParse({ requestId: request.id, podId, sealed: sealAnswer(key, request.id, answer) });
    if (!sealed.success) throw new HelmError("bad_request", "This is too long to send to the computer that asks. Fill it in there.");
    this.foreign.set(request.id, { podId, ask, answer: sealed.data });
    const resolved: SecretRequest = { ...request, status, resolvedAt: this.core.clock().toISOString() };
    this.hub.publish({ type: "secret_request.resolved", request: resolved });
    this.onNews();
    return resolved;
  }

  /** Another pod's form that nobody answered yet. */
  private foreignAsk(id: string): ForeignAsk | undefined {
    const foreign = this.foreign.get(id);
    if (foreign?.answer) throw new HelmError("conflict", "This secret request is already resolved.");
    return foreign;
  }

  /* -------------------------------- answering -------------------------------- */

  submit(id: string, values: Record<string, string>): SecretRequest {
    const foreign = this.foreignAsk(id);
    const request = foreign?.ask.request ?? this.require(id);
    if (request.status !== "pending") throw new HelmError("conflict", "This secret request is already resolved.");
    if (this.expired(request)) {
      const reason = "The secret request expired.";
      if (!foreign) this.resolve(request, "expired", { status: "cancelled", delivery: request.delivery, reason });
      throw new HelmError("conflict", reason);
    }
    const entries = request.fields.map((field) => {
      const value = Object.hasOwn(values, field.name) ? values[field.name] : undefined;
      if (field.required && !value?.trim()) throw new HelmError("bad_request", `Missing required field: ${field.name}`);
      return { field, value };
    });
    if (foreign) return this.sendAnswer(foreign, "submitted", { values: Object.fromEntries(entries.flatMap(({ field, value }) => (value ? [[field.name, value]] : []))) });

    const fields: [string, FieldResult][] = [];
    const secrets: [string, string][] = [];
    let directory: string | undefined;
    try {
      for (const { field, value } of entries) {
        if (value === undefined || value === "") continue;
        if (!field.secret) {
          fields.push([field.name, { kind: "value", value }]);
        } else if (request.delivery === "file") {
          if (!directory) {
            directory = mkdtempSync(join(tmpdir(), "helm-secret-"));
            chmodSync(directory, 0o700);
          }
          // Use an internal filename so field names cannot influence the path.
          const path = join(directory, crypto.randomUUID());
          writeFileSync(path, value, { mode: 0o600, flag: "wx" });
          fields.push([field.name, { kind: "file", path }]);
        } else {
          const secretName = field.secretName ?? field.name;
          secrets.push([secretName, value]);
          fields.push([field.name, { kind: "secretRef", ref: `secret:${secretName}`, secretName }]);
        }
      }
      if (secrets.length) this.secrets.setMany(secrets);
    } catch {
      if (directory) rmSync(directory, { recursive: true, force: true });
      throw new HelmError("internal", "Could not store the secret input. Please retry.");
    }
    if (directory) {
      const path = directory;
      const timer = setTimeout(() => this.removeFiles(path), TTL);
      timer.unref();
      this.files.set(path, timer);
    }
    return this.resolve(request, "submitted", {
      status: "submitted", delivery: request.delivery, results: Object.fromEntries(fields),
    });
  }

  cancel(id: string, reason = "The owner cancelled the secret request."): SecretRequest {
    const foreign = this.foreignAsk(id);
    if (foreign) return this.sendAnswer(foreign, "cancelled", { cancel: reason });
    const request = this.require(id);
    return this.resolve(request, "cancelled", { status: "cancelled", delivery: request.delivery, reason });
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe();
    for (const id of this.waiters.keys()) this.cancel(id, "The daemon is stopping.");
    for (const path of this.files.keys()) this.removeFiles(path);
  }

  private removeFiles(path: string): void {
    clearTimeout(this.files.get(path));
    rmSync(path, { recursive: true, force: true });
    this.files.delete(path);
  }

  private require(id: string): SecretRequest {
    const request = this.requests.get(id);
    if (!request) throw new HelmError("not_found", "This secret request is gone.");
    return request;
  }

  private resolve(request: SecretRequest, status: Exclude<SecretRequestStatus, "pending">, result: RequestResult): SecretRequest {
    const waiter = this.waiters.get(request.id);
    if (!waiter) return this.requests.get(request.id) ?? request;
    this.waiters.delete(request.id);
    const resolved = { ...request, status, resolvedAt: this.core.clock().toISOString() };
    this.requests.set(request.id, resolved);
    const recent = [...this.requests.values()].filter((item) => item.status !== "pending");
    for (const item of recent.slice(0, Math.max(0, recent.length - MAX_RECENT))) this.requests.delete(item.id);
    waiter.finish(result);
    this.hub.publish({ type: "secret_request.resolved", request: resolved });
    this.onNews();
    return resolved;
  }
}
