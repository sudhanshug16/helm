import {
  isUpdateActive, newId, normalizePodUrl, PeerUpdateAcceptance, PeerUpdateStatus, UpdateRelayPath, UpdateRepo,
  type ClientUpdateRegistration, type ConnectedClientInfo, type HelmStreamEvent, type MeshUpdateStatus,
  type PeerUpdateRequest, type PodUpdateState, type UpdateApplyInput, type UpdateApplyResult,
  type UpdateComponent, type UpdateConfig, type UpdatePhase, type UpdateReason,
} from "@helm/protocol";
import { CHECKSUM_NAME, daemonAsset, desktopAsset, desktopCommandAssets, type Release, type ReleaseClient } from "./release-client";
import { isNewerVersion } from "./semver";
import type { DesktopInstallation, UpdateInstaller } from "./installer";
import { errorMessage } from "../util/log";

const DEFAULT_REPO = "sudhanshug16/helm";
const RETRIES_KEY = "local.updates.retries";
/** Longest a peer may report nothing new while it updates. */
const TIMEOUT = 10 * 60_000;

interface Peer {
  baseUrl: string;
  podId?: string;
  podName?: string;
  version?: string;
}

type PeerRoute = { baseUrl: string; via: string[] };

interface UpdateManagerOptions {
  pod: () => Pick<PodUpdateState, "podId" | "podName" | "baseUrl" | "daemonVersion">;
  peers: () => Peer[];
  readPeer: (baseUrl: string, via: string[]) => Promise<unknown>;
  sendPeer: (baseUrl: string, request: PeerUpdateRequest) => Promise<unknown>;
  settings: { get<T>(key: string, fallback: T): T; set<T>(key: string, value: T): T };
  releases: Pick<ReleaseClient, "release" | "checksums">;
  installer: Pick<UpdateInstaller, "platform" | "desktop" | "desktopAsset" | "installDesktop" | "installDaemon"> &
    Partial<Pick<UpdateInstaller, "bundledDesktopApp">>;
  publish: (event: HelmStreamEvent) => void;
  repo?: string;
  now?: () => number;
  pollMs?: number;
  presenceMs?: number;
  settleMs?: number;
}

type Retry = { count: number; after: number };
type LocalPhase = Pick<PodUpdateState, "phase" | "detail" | "error" | "progressPercent" | "updatedAt">;
type UpdateTarget = UpdateApplyResult["targets"][number];
type PlannedPeer = { url: string; status: PeerUpdateStatus; components: UpdateComponent[]; clients: ConnectedClientInfo[] };

/** The phase of a pod that isn't updating. One that is behind but can't update itself, a Cloud Pod, is not up to date. */
const restingPhase = (release: Release, pod: Pick<PodUpdateState, "updateAvailable" | "daemonVersion">): UpdatePhase =>
  pod.updateAvailable ? "available" : isNewerVersion(release.version, pod.daemonVersion) ? "idle" : "up_to_date";

export class UpdateManager {
  private latest?: Release;
  private checkedAt?: string;
  private desktop?: DesktopInstallation;
  private desktopAt = -Infinity;
  private detectingDesktop?: Promise<void>;
  private phase: LocalPhase = { phase: "idle" };
  private activeVersion?: string;
  private readonly clients = new Map<string, { info: ConnectedClientInfo; socket: object }>();
  private readonly peerRoutes = new Map<string, PeerRoute>();
  private readonly peerStatuses = new Map<string, PeerUpdateStatus>();
  private readonly peerReads = new Map<string, Promise<PeerUpdateStatus>>();
  private readonly peerErrors = new Map<string, string>();
  private refreshing?: Promise<void>;
  private checking?: Promise<MeshUpdateStatus>;
  private localJob?: Promise<void>;
  private restartPending = false;
  private applying = false;
  private meshJob?: Promise<void>;
  private timers: ReturnType<typeof setInterval>[] = [];
  private stopped = false;
  private enabled = false;
  private lastSummary?: string;
  private lastStatus?: MeshUpdateStatus;
  private readonly now: () => number;
  private readonly defaultRepo: string;
  private readonly retries: Record<string, Retry>;
  private lastConfig?: UpdateConfig;

  constructor(private readonly opts: UpdateManagerOptions) {
    this.now = opts.now ?? Date.now;
    this.defaultRepo = opts.repo ? UpdateRepo.parse(opts.repo) : DEFAULT_REPO;
    this.retries = opts.settings.get<Record<string, Retry>>(RETRIES_KEY, {});
  }

  private time(): string { return new Date(this.now()).toISOString(); }

  config(input: Partial<UpdateConfig> = {}): UpdateConfig {
    if (input.repo !== undefined) this.opts.settings.set("updates.repo", UpdateRepo.parse(input.repo));
    if (input.autoUpdate !== undefined) this.opts.settings.set("updates.autoUpdate", input.autoUpdate);
    const repo = UpdateRepo.safeParse(this.opts.settings.get("updates.repo", this.defaultRepo));
    return { repo: repo.success ? repo.data : this.defaultRepo, autoUpdate: this.opts.settings.get<boolean>("updates.autoUpdate", false) === true };
  }

  configChanged(): UpdateConfig {
    const config = this.config();
    const previous = this.lastConfig;
    this.lastConfig = config;
    if (previous?.repo !== config.repo && this.latest?.repo !== config.repo) {
      this.latest = undefined;
      this.checkedAt = undefined;
    }
    this.emitSummary();
    if (this.enabled) {
      if (!previous || previous.repo !== config.repo) void this.check().then(() => this.maybeAuto()).catch(() => {});
      else if (previous.autoUpdate !== config.autoUpdate && config.autoUpdate) void this.maybeAuto().catch(() => {});
    }
    return config;
  }

  start(intervalMs: number, checkEnabled = true): void {
    this.stopped = false;
    this.enabled = checkEnabled && intervalMs > 0;
    this.lastConfig = this.config();
    this.timers.push(setInterval(() => {
      void this.refreshPeers().then(() => this.configChanged()).then(() => this.maybeAuto()).catch(() => {});
    }, this.opts.presenceMs ?? 10_000));
    if (this.enabled) {
      const check = () => void this.check().then(() => this.maybeAuto()).catch(() => {});
      this.timers.push(setInterval(check, intervalMs));
      check();
    }
    for (const timer of this.timers) timer.unref();
  }

  stop(): void {
    this.lastStatus ??= this.summary();
    this.stopped = true;
    this.enabled = false;
    for (const timer of this.timers.splice(0)) clearInterval(timer);
  }

  registerClient(metadata: ClientUpdateRegistration, socket: object): void {
    const { podId } = this.opts.pod();
    this.clients.set(metadata.clientId, { info: { ...metadata, connectedPodId: podId, connectedAt: this.time() }, socket });
    this.emitSummary();
    void this.maybeAuto().catch(() => {});
  }

  unregisterClient(clientId: string, socket: object): void {
    if (this.clients.get(clientId)?.socket !== socket) return;
    this.clients.delete(clientId);
    this.emitSummary();
  }

  async localStatus(): Promise<PeerUpdateStatus> {
    await this.refreshDesktop();
    return {
      pod: this.localState(), clients: this.localClients(),
      platform: this.opts.installer.platform, desktopKind: this.desktop?.kind, peers: this.directPeers(),
      repo: this.config().repo, autoCoordinator: this.enabled,
    };
  }

  async status(): Promise<MeshUpdateStatus> {
    await Promise.all([this.refreshDesktop(), this.refreshPeers()]);
    return this.summary();
  }

  check(): Promise<MeshUpdateStatus> {
    if (this.checking) return this.checking;
    const { repo } = this.config();
    if (!this.localJob && !this.restartPending) this.setPhase("checking");
    this.checking = (async () => {
      try {
        const [release] = await Promise.all([this.opts.releases.release(repo), this.refreshDesktop(true), this.refreshPeers()]);
        if (this.stopped || repo !== this.config().repo) return this.emitSummary();
        this.latest = release;
        this.checkedAt = this.time();
        if (!this.localJob && !this.restartPending) this.setPhase(restingPhase(release, this.localState()));
      } catch (error) {
        if (!this.stopped && repo === this.config().repo) {
          this.checkedAt = this.time();
          if (!this.localJob && !this.restartPending) this.setPhase("error", undefined, undefined, errorMessage(error));
        }
      }
      return this.emitSummary();
    })().finally(() => { this.checking = undefined; });
    return this.checking;
  }

  async apply(input: UpdateApplyInput, requestingClient?: string, reason: UpdateReason = "manual"): Promise<UpdateApplyResult> {
    const { scope } = input;
    const { repo } = this.config();
    const release = await this.resolveRelease(repo, input.targetVersion, reason);
    const result: UpdateApplyResult = { started: false, targetVersion: release.version, targets: [], clientCommandsSent: 0 };
    if (scope === "client") {
      if (input.includeDesktop !== false) {
        const matching = this.localClients().filter((client) => !requestingClient || client.clientId === requestingClient);
        result.clientCommandsSent = this.commandClients(release, matching, reason);
        result.started = result.clientCommandsSent > 0;
      }
      return result;
    }
    if (this.applying || this.meshJob) throw new Error("A mesh update is already in progress");
    this.applying = true;
    try {
      const local = await this.localStatus();
      const which = new Set(input.podIds ?? []);
      if (scope === "pod" && !which.size) throw new Error("Select at least one pod to update");
      if (scope !== "daemon") await this.refreshPeers();
      this.assertReleaseAllowed(release, reason);
      const includeDaemon = input.includeDaemon !== false;
      const includeDesktop = scope !== "daemon" && input.includeDesktop !== false;
      // On Windows (or a headless pod with a thin desktop client), helmd does not replace the desktop app on disk itself,
      // so scope "pod" must also send client commands to self-updating desktop clients attached to that pod.
      const needsClientCommands = (state: PeerUpdateStatus) => !state.pod.desktopInstalled || state.desktopKind === "windows";
      const wantsLocalClients = includeDesktop && (scope === "mesh" || (scope === "pod" && which.has(local.pod.podId) && needsClientCommands(local)));
      const useLocal = scope !== "pod" || which.has(local.pod.podId);
      const components = useLocal ? this.components(local, release, includeDaemon, includeDesktop, reason) : [];
      const plans: PlannedPeer[] = [];
      const known = new Set([local.pod.podId]);
      const remoteIds = new Set<string>();
      if (scope !== "daemon") {
        for (const [url, status] of this.peerStatuses) {
          const id = status.pod.podId;
          known.add(id);
          if (id === local.pod.podId || remoteIds.has(id) || this.peerErrors.has(url) || (scope === "pod" && !which.has(id))) continue;
          const peerComponents = this.components(status, release, includeDaemon, includeDesktop, reason, false)
            .filter((part) => this.canRetry(release, `peer:${id}:${part}`, reason));
          const wantsPeerClients = includeDesktop && (scope === "mesh" || (scope === "pod" && needsClientCommands(status)));
          const clients = wantsPeerClients ? this.eligibleClients(release, status.clients)
            .filter(({ clientId }) => this.canRetry(release, `peer:${id}:client:${clientId}`, reason)) : [];
          if (!peerComponents.length && !clients.length) continue;
          remoteIds.add(id);
          plans.push({ url, status, components: peerComponents, clients });
        }
      }
      if (scope === "pod") {
        const missing = [...which].filter((id) => !known.has(id) || (id !== local.pod.podId &&
          ![...this.peerStatuses].some(([url, status]) => status.pod.podId === id && !this.peerErrors.has(url))));
        if (missing.length) throw new Error(`Update status is unavailable for ${missing.join(", ")}`);
      }

      const dispatch = async (plan: PlannedPeer) => {
        const id = plan.status.pod.podId;
        for (const part of plan.components) this.recordAttempt(release, `peer:${id}:${part}`, reason);
        for (const { clientId } of plan.clients) this.recordAttempt(release, `peer:${id}:client:${clientId}`, reason);
        const route = this.route(plan.url);
        try {
          const response = PeerUpdateAcceptance.parse(await this.opts.sendPeer(route.baseUrl, {
            daemon: plan.components.includes("daemon"), desktop: plan.components.includes("desktop"),
            clients: plan.clients.length > 0, targetVersion: release.version, reason, repo: release.repo,
            ...(route.via.length && { via: route.via }),
          }));
          if (response.targetVersion !== release.version || response.targets.some((target) => target.podId !== id)) {
            throw new Error("Peer accepted an unexpected update target");
          }
          return { plan, response };
        } catch (error) {
          this.peerErrors.set(plan.url, errorMessage(error));
          this.emitSummary();
          return undefined;
        }
      };
      // A relay must forward its peers' requests before its own daemon can restart.
      const waves = new Map<number, PlannedPeer[]>();
      for (const plan of plans) {
        const depth = this.route(plan.url).via.length;
        const wave = waves.get(depth) ?? [];
        wave.push(plan);
        waves.set(depth, wave);
      }
      const accepted: Awaited<ReturnType<typeof dispatch>>[] = [];
      for (const depth of [...waves.keys()].sort((a, b) => b - a)) {
        accepted.push(...await Promise.all(waves.get(depth)!.map(dispatch)));
      }
      const watching: PlannedPeer[] = [];
      for (const item of accepted) {
        if (!item) continue;
        result.targets.push(...item.response.targets);
        result.clientCommandsSent += item.response.clientCommandsSent;
        if (item.response.targets.length) watching.push({ ...item.plan, components: item.response.targets[0]!.components });
      }
      if (wantsLocalClients) result.clientCommandsSent += this.commandClients(release, this.localClients(), reason);

      if (components.length && !this.localJob && !this.restartPending) {
        result.targets.push({ podId: local.pod.podId, podName: local.pod.podName, components });
      }
      const updateLocal = result.targets.some((target) => target.podId === local.pod.podId);
      if (updateLocal && scope === "mesh" && watching.length) {
        this.meshJob = Promise.all(watching.map((peer) => this.watchPeer(peer, release)))
          .then(() => {
            if (!this.stopped && this.config().repo === release.repo && (reason === "manual" || this.config().autoUpdate)) {
              this.startLocal(release, components, reason);
            }
          }).finally(() => { this.meshJob = undefined; });
      } else {
        if (updateLocal) this.startLocal(release, components, reason);
        if (watching.length) {
          this.meshJob = Promise.all(watching.map((peer) => this.watchPeer(peer, release))).then(() => {})
            .finally(() => { this.meshJob = undefined; });
        }
      }
      result.started = result.targets.length > 0 || result.clientCommandsSent > 0;
      return result;
    } finally {
      this.applying = false;
    }
  }

  async statusVia(via: string[]): Promise<PeerUpdateStatus> {
    const [next, ...remainder] = this.relayPath(via);
    return PeerUpdateStatus.parse(await this.opts.readPeer(next, remainder));
  }

  async updateVia(input: PeerUpdateRequest): Promise<UpdateApplyResult> {
    const [next, ...remainder] = this.relayPath(input.via ?? []);
    return PeerUpdateAcceptance.parse(await this.opts.sendPeer(next, { ...input, via: remainder }));
  }

  private relayPath(path: string[]): [string, ...string[]] {
    const [next, ...remainder] = UpdateRelayPath.parse(path);
    if (!next || !this.directPeers().some(({ baseUrl }) => baseUrl === next)) throw new Error("The next update relay is not a known mesh peer");
    return [next, ...remainder];
  }

  /** Accept a signed request from another pod. The installation runs after acceptance. */
  async accept(input: PeerUpdateRequest): Promise<UpdateApplyResult> {
    const config = this.config();
    if (input.repo && input.repo !== config.repo) throw new Error("The update repository differs from this pod's settings");
    const release = await this.resolveRelease(config.repo, input.targetVersion, input.reason);
    this.assertReleaseAllowed(release, input.reason);
    const local = await this.localStatus();
    const components = this.components(local, release, input.daemon, input.desktop, input.reason);
    const clientCommandsSent = input.clients === false || (!input.desktop && !input.clients)
      ? 0 : this.commandClients(release, this.localClients(), input.reason);
    let targets: UpdateTarget[] = [];
    if (components.length && !this.localJob && !this.restartPending && !this.meshJob && !this.applying) {
      this.startLocal(release, components, input.reason);
      targets = [{ podId: local.pod.podId, podName: local.pod.podName, components }];
    }
    return { started: targets.length > 0 || clientCommandsSent > 0, targetVersion: release.version, targets, clientCommandsSent };
  }

  /** Only the lowest reachable update-capable pod runs automatic fan-out. */
  async maybeAuto(): Promise<void> {
    const config = this.config();
    const release = this.latest;
    if (!this.enabled || !config.autoUpdate || !release?.stable || this.applying || this.meshJob || this.localJob || this.restartPending) return;
    const self = this.opts.pod().podId;
    if ([...this.peerStatuses].some(([url, peer]) =>
      peer.pod.podId < self && !this.peerErrors.has(url) && peer.autoCoordinator !== false && (!peer.repo || peer.repo === config.repo),
    )) return;
    const status = this.summary();
    if (!status.pods.some((pod) => pod.updateAvailable) && !this.eligibleClients(release, status.clients).length) return;
    await this.apply({ scope: "mesh", targetVersion: release.version }, undefined, "auto");
  }

  private assertReleaseAllowed(release: Release, reason: UpdateReason): void {
    const { repo, autoUpdate } = this.config();
    if (release.repo !== repo) throw new Error("The update repository changed. Check for updates again.");
    if (reason === "auto" && (!release.stable || !autoUpdate)) throw new Error("Stable automatic updates are disabled on this pod");
    if (!release.assets.has(CHECKSUM_NAME)) throw new Error(`Release ${release.tag} is missing ${CHECKSUM_NAME}`);
  }

  private async resolveRelease(repo: string, target?: string, reason: UpdateReason = "manual"): Promise<Release> {
    const current = this.latest;
    if (target || reason === "auto") {
      const release = current?.repo === repo && (!target || target.replace(/^v/, "") === current.version)
        ? current : await this.opts.releases.release(repo, target);
      if (!target && this.config().repo === repo) {
        this.latest = release;
        this.checkedAt ??= this.time();
        this.emitSummary();
      }
      return release;
    }
    let release: Release;
    try {
      release = await this.opts.releases.release(repo);
    } catch (error) {
      if (current?.repo === repo) return current;
      throw new Error(`Could not check GitHub for the latest release, and no release is remembered yet (${errorMessage(error)})`);
    }
    if (this.config().repo === repo) {
      this.latest = release;
      this.checkedAt = this.time();
      if (!this.localJob && !this.restartPending) this.setPhase(restingPhase(release, this.localState()));
      this.emitSummary();
    }
    return release;
  }

  private components(
    state: PeerUpdateStatus, release: Release, daemon: boolean, desktop: boolean, reason: UpdateReason, local = true,
  ): UpdateComponent[] {
    const result: UpdateComponent[] = [];
    const { pod, platform, desktopKind } = state;
    let supportedDesktop = pod.availableComponents?.includes("desktop") ?? false;
    if (platform && desktopKind) supportedDesktop = !!desktopAsset(release, platform, desktopKind);
    let supportedDaemon = platform ? !!daemonAsset(release, platform) : pod.availableComponents?.includes("daemon") ?? false;
    // A helmd bundled inside the signed Helm.app only updates by replacing the whole app.
    if (local && daemon && this.opts.installer.bundledDesktopApp?.()) {
      desktop = true;
      supportedDaemon &&= supportedDesktop || !pod.desktopInstalled;
    }
    if (daemon && supportedDaemon && isNewerVersion(release.version, pod.daemonVersion) &&
        (!local || this.canRetry(release, "daemon", reason))) result.push("daemon");

    if (desktop && supportedDesktop && pod.desktopInstalled && (!pod.desktopVersion || isNewerVersion(release.version, pod.desktopVersion)) &&
        (!local || this.canRetry(release, "desktop", reason))) result.push("desktop");
    return result;
  }

  private retryKey(release: Release, target: string): string { return `${release.repo}@${release.version}:${target}`; }

  private canRetry(release: Release, target: string, reason: UpdateReason): boolean {
    if (reason === "manual") return true;
    const retry = this.retries[this.retryKey(release, target)];
    return !retry || (retry.count < 3 && retry.after <= this.now());
  }

  private recordAttempt(release: Release, target: string, reason: UpdateReason): void {
    if (reason === "manual") return;
    const key = this.retryKey(release, target);
    const count = (this.retries[key]?.count ?? 0) + 1;
    delete this.retries[key];
    this.retries[key] = { count, after: this.now() + 30_000 * 4 ** (count - 1) };
    const keys = Object.keys(this.retries);
    for (const old of keys.slice(0, Math.max(0, keys.length - 512))) delete this.retries[old];
    this.opts.settings.set(RETRIES_KEY, this.retries);
  }

  private eligibleClients(release: Release, clients: ConnectedClientInfo[]): ConnectedClientInfo[] {
    const platforms = new Set(desktopCommandAssets(release).map(({ platform }) => platform));
    return clients.filter((client) => client.clientKind === "desktop" && client.canSelfUpdate &&
      platforms.has(client.platform) && isNewerVersion(release.version, client.version));
  }

  private commandClients(release: Release, clients: ConnectedClientInfo[], reason: UpdateReason): number {
    this.assertReleaseAllowed(release, reason);
    const sums = release.assets.get(CHECKSUM_NAME)!;
    const targetClientIds = this.eligibleClients(release, clients)
      .filter(({ clientId }) => this.canRetry(release, `client:${clientId}`, reason))
      .map(({ clientId }) => {
        this.recordAttempt(release, `client:${clientId}`, reason);
        return clientId;
      });
    if (!targetClientIds.length) return 0;
    this.opts.publish({
      type: "system.update.client_command",
      command: {
        commandId: newId("command"), targetVersion: release.version, releaseTag: release.tag, releaseUrl: release.url,
        sha256SumsUrl: sums.url, assets: desktopCommandAssets(release), targetClientIds, reason,
      },
    });
    return targetClientIds.length;
  }

  private startLocal(release: Release, components: UpdateComponent[], reason: UpdateReason): void {
    for (const component of components) this.recordAttempt(release, component, reason);
    this.activeVersion = release.version;
    this.setPhase("downloading", `Preparing ${release.tag}`);
    this.localJob = Promise.resolve().then(async () => {
      const sums = await this.opts.releases.checksums(release);
      if (this.stopped) return;
      const desktop = this.desktop;
      const progress = (phase: UpdatePhase, detail: string, percent?: number) => this.setPhase(phase, detail, percent);
      let desktopError: string | undefined;
      if (components.includes("desktop") && desktop) {
        const asset = this.opts.installer.desktopAsset(release, desktop);
        if (!asset) throw new Error("No matching Helm Desktop installer on this release");
        try {
          await this.opts.installer.installDesktop(release, asset, sums, desktop, progress);
          await this.refreshDesktop(true);
        } catch (error) {
          desktopError = errorMessage(error);
        }
      }
      if (components.includes("daemon") && desktopError && this.opts.installer.bundledDesktopApp?.()) {
        throw new Error(desktopError);
      }
      if (components.includes("daemon")) {
        const asset = daemonAsset(release, this.opts.installer.platform);
        if (!asset) throw new Error("No matching helmd archive on this release");
        const restart = await this.opts.installer.installDaemon(release, asset, sums, progress);
        this.restartPending = true;
        this.setPhase("restarting", `Restarting helmd into ${release.tag}`, undefined, desktopError);
        try { await restart(); } catch (error) { this.restartPending = false; throw error; }
      } else if (desktopError) {
        throw new Error(desktopError);
      } else {
        this.setPhase(this.localState().updateAvailable ? "available" : "up_to_date", `Installed ${release.tag}`, 100);
      }
    }).catch((error) => {
      this.setPhase("error", undefined, undefined, errorMessage(error));
    }).finally(() => {
      if (!this.restartPending) this.activeVersion = undefined;
      this.localJob = undefined;
      this.emitSummary();
    });
  }

  private async watchPeer(plan: PlannedPeer, release: Release): Promise<void> {
    const patience = this.opts.settleMs ?? TIMEOUT;
    let deadline = this.now() + patience;
    const baseline = plan.status.pod.updatedAt;
    let latest = baseline;
    while (!this.stopped && this.now() < deadline) {
      try {
        const status = await this.readPeer(plan.url);
        const pod = status.pod;
        if (plan.components.every((part) => {
          const installed = part === "daemon" ? pod.daemonVersion : pod.desktopVersion;
          return !!installed && (installed === release.version || isNewerVersion(installed, release.version));
        })) return;
        if (pod.phase === "error" && pod.updatedAt !== baseline) return;
        if (!isUpdateActive(pod.phase) && pod.updatedAt !== baseline && pod.detail?.startsWith("Installed ")) return;
        // A slow download is not a stuck one.
        if (isUpdateActive(pod.phase) && pod.updatedAt !== latest) {
          latest = pod.updatedAt;
          deadline = this.now() + patience;
        }
      } catch {
        // A daemon may be unreachable while its service restarts.
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.opts.pollMs ?? 1200);
        timer.unref();
      });
    }
    if (!this.stopped) {
      this.peerErrors.set(plan.url, `Timed out waiting for ${release.tag}`);
      this.emitSummary();
    }
  }

  private async refreshDesktop(force = false): Promise<void> {
    if (this.detectingDesktop) return this.detectingDesktop;
    if (!force && this.now() - this.desktopAt < 10_000) return;
    this.detectingDesktop = this.opts.installer.desktop().then((desktop) => {
      this.desktop = desktop;
      this.desktopAt = this.now();
    }).finally(() => { this.detectingDesktop = undefined; });
    return this.detectingDesktop;
  }

  private directPeers(): Peer[] {
    return this.opts.peers().flatMap((peer) => {
      try { return [{ ...peer, baseUrl: normalizePodUrl(peer.baseUrl) }]; } catch { return []; }
    });
  }

  private route(url: string): PeerRoute {
    return this.peerRoutes.get(url) ?? { baseUrl: url, via: [] };
  }

  private refreshPeers(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.refreshing ??= (async () => {
      const local = this.opts.pod();
      const visited = new Set([local.baseUrl]);
      let pending = this.directPeers().filter(({ podId, baseUrl }) => podId !== local.podId && baseUrl !== local.baseUrl);
      for (const { baseUrl } of pending) this.peerRoutes.set(baseUrl, { baseUrl, via: [] });
      while (pending.length && !this.stopped) {
        const batch = pending.filter(({ baseUrl }) => {
          if (visited.has(baseUrl) || visited.size >= 1000) return false;
          visited.add(baseUrl);
          return true;
        });
        pending = [];
        const results = await Promise.allSettled(batch.map(({ baseUrl }) => this.readPeer(baseUrl)));
        for (const [index, result] of results.entries()) {
          if (result.status !== "fulfilled" || result.value.pod.podId === local.podId) continue;
          const route = this.route(batch[index]!.baseUrl);
          if (route.via.length >= 12) continue;
          for (const peer of result.value.peers ?? []) {
            if (peer.podId === local.podId || visited.has(peer.baseUrl) || pending.some(({ baseUrl }) => baseUrl === peer.baseUrl)) continue;
            this.peerRoutes.set(peer.baseUrl, { baseUrl: route.baseUrl, via: [...route.via, peer.baseUrl] });
            pending.push(peer);
          }
        }
      }
      for (const url of this.peerRoutes.keys()) {
        if (visited.has(url)) continue;
        this.peerRoutes.delete(url);
        this.peerStatuses.delete(url);
        this.peerErrors.delete(url);
      }
      this.emitSummary();
    })().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private readPeer(url: string): Promise<PeerUpdateStatus> {
    const previous = this.peerReads.get(url);
    if (previous) return previous;
    const { baseUrl, via } = this.route(url);
    const reading = this.opts.readPeer(baseUrl, via).then((raw) => {
      const status = PeerUpdateStatus.parse(raw);
      if (status.pod.podId !== this.opts.pod().podId) {
        this.peerStatuses.set(url, status);
        this.peerErrors.delete(url);
        this.emitSummary();
      }
      return status;
    }).catch((error) => {
      this.peerErrors.set(url, errorMessage(error));
      this.emitSummary();
      throw error;
    }).finally(() => this.peerReads.delete(url));
    this.peerReads.set(url, reading);
    return reading;
  }

  private localClients(): ConnectedClientInfo[] { return [...this.clients.values()].map(({ info }) => info); }

  private localState(): PodUpdateState {
    const pod = {
      ...this.opts.pod(), desktopInstalled: !!this.desktop, desktopVersion: this.desktop?.version,
      latestVersion: this.activeVersion ?? this.latest?.version, updateAvailable: false,
      checkedAt: this.checkedAt, ...this.phase,
    };
    const release = this.latest;
    const availableComponents = release ? this.components({
      pod, clients: [], platform: this.opts.installer.platform, desktopKind: this.desktop?.kind,
    }, release, true, true, "manual") : [];
    return { ...pod, availableComponents, updateAvailable: availableComponents.length > 0 };
  }

  private summary(): MeshUpdateStatus {
    const config = this.config();
    const release = this.latest?.repo === config.repo ? this.latest : undefined;
    const local = this.localState();
    const pods = new Map<string, PodUpdateState>([[local.podId, local]]);
    const clients = this.localClients();
    for (const [url, peer] of this.peerStatuses) {
      const { pod } = peer;
      const error = this.peerErrors.get(url);
      if (pods.has(pod.podId) && (pod.podId === local.podId || error || pods.get(pod.podId)?.phase !== "error")) continue;
      const availableComponents = release && !error ? this.components(peer, release, true, true, "manual", false) : [];
      pods.set(pod.podId, {
        ...pod, latestVersion: release?.version ?? pod.latestVersion,
        availableComponents, updateAvailable: availableComponents.length > 0,
        ...(error ? { phase: "error", error } :
          ["idle", "available", "up_to_date"].includes(pod.phase) && release
            ? { phase: restingPhase(release, { ...pod, updateAvailable: availableComponents.length > 0 }) } : {}),
      });
      if (!error) clients.push(...peer.clients);
    }
    for (const peer of this.opts.peers()) {
      const podId = peer.podId ?? peer.baseUrl;
      if (pods.has(podId) || this.peerStatuses.has(peer.baseUrl)) continue;
      pods.set(podId, {
        podId, podName: peer.podName ?? new URL(peer.baseUrl).host, baseUrl: peer.baseUrl,
        daemonVersion: peer.version ?? "Unknown", desktopInstalled: false,
        updateAvailable: false, phase: this.peerErrors.has(peer.baseUrl) ? "error" : "idle",
        error: this.peerErrors.get(peer.baseUrl),
      });
    }
    return {
      ...config, latestVersion: release?.version, releaseTag: release?.tag, releaseUrl: release?.url,
      releaseNotes: release?.notes, publishedAt: release?.publishedAt, checkedAt: this.checkedAt,
      desktopPlatforms: release ? [...new Set(desktopCommandAssets(release).map(({ platform }) => platform))] : undefined,
      pods: [...pods.values()], clients: [...new Map(clients.map((client) => [client.clientId, client])).values()],
    };
  }

  private setPhase(phase: UpdatePhase, detail?: string, progressPercent?: number, error?: string): void {
    this.phase = { phase, detail, progressPercent, error, updatedAt: this.time() };
    if (!this.stopped) this.opts.publish({ type: "system.update.status", status: this.localState() });
  }

  private emitSummary(): MeshUpdateStatus {
    if (this.stopped && this.lastStatus) return this.lastStatus;
    const status = this.summary();
    this.lastStatus = status;
    const serialized = JSON.stringify(status);
    if (!this.stopped && this.lastSummary !== serialized) {
      this.lastSummary = serialized;
      this.opts.publish({ type: "system.update.status", status });
    }
    return status;
  }
}
