import type { HelmCore } from "@helm/core";
import type { ConnectorConfig } from "@helm/protocol";
import { SecretStore } from "../secrets";
import type { Logger } from "../util/log";
import type { EventBus } from "./bus";

const CHECK_INTERVAL = 10 * 60_000;
const STUCK_AFTER = 2 * 60_000;

interface AutoCorrectServices {
  core: HelmCore;
  bus: EventBus;
  secrets: SecretStore;
  logger: Logger;
  isAnchor: () => boolean;
  slackConnector: () => ConnectorConfig | undefined;
  reloadSlack: () => Promise<void>;
}

export class AutoCorrector {
  private timer?: ReturnType<typeof setInterval>;
  private unsub?: () => void;
  private checking = false;
  private unavailable?: { id: string; since: number };
  private lastReload = new Map<string, number>();

  constructor(private readonly services: AutoCorrectServices) {}

  start(): void {
    if (this.timer) return;
    const { bus, core } = this.services;
    const offIngest = bus.onIngest(({ event }) => {
      if (event.source === "internal" && ["run.failed", "pod.offline"].includes(event.channelOrRepo)) this.scheduleCheck();
    });
    const offStatus = core.subscribe((event) => {
      if (event.type === "connector.status") this.observeSlack();
    });
    this.unsub = () => { offIngest(); offStatus(); };
    this.timer = setInterval(() => this.scheduleCheck(), CHECK_INTERVAL);
    this.timer.unref();
    this.scheduleCheck();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.unsub?.();
    this.unsub = undefined;
    this.unavailable = undefined;
    this.lastReload.clear();
  }

  private scheduleCheck(): void {
    queueMicrotask(() => {
      if (this.timer) void this.runCheck().catch(() => this.services.logger.warn("Automatic configuration check failed"));
    });
  }

  private observeSlack(): ConnectorConfig | undefined {
    const { slackConnector, secrets, isAnchor, core } = this.services;
    const connector = slackConnector();
    const config = connector?.config;
    const ref = config?.appToken;
    if (!isAnchor() || !connector?.enabled || !config || config.socketMode === false ||
        !["disconnected", "error", "connecting"].includes(connector.status) ||
        !SecretStore.isRef(ref) || !ref.startsWith("secret:") || !secrets.resolveRef(ref) ||
        Object.values(config).some((value) => SecretStore.isRef(value) && value.startsWith("secret:") && !secrets.resolveRef(value))) {
      this.unavailable = undefined;
      return undefined;
    }
    // A retry briefly reports "connecting". Count time since the first failure
    // until the socket connects successfully.
    if (connector.status === "connecting") return undefined;
    if (this.unavailable?.id !== connector.id) this.unavailable = { id: connector.id, since: core.clock().getTime() };
    return connector;
  }

  async runCheck(): Promise<void> {
    const { core, isAnchor, reloadSlack } = this.services;
    if (this.checking || !isAnchor()) return;
    this.checking = true;
    try {
      if (!core.getConfiguredDefaultRoleId()) {
        const roles = core.listRoles().filter((role) => role.kind === "permanent");
        const best = roles.find((role) => /^orchestrator$/i.test(role.name) || role.slug === "orchestrator") ??
          roles.find((role) => /^main$/i.test(role.name) || role.slug === "main") ?? roles[0];
        if (best) core.setDefaultAgent(best.id);
      }
      const connector = this.observeSlack();
      const now = core.clock().getTime();
      for (const [id, at] of this.lastReload) {
        if (now - at >= CHECK_INTERVAL) this.lastReload.delete(id);
      }
      if (connector && this.unavailable && now - this.unavailable.since >= STUCK_AFTER && !this.lastReload.has(connector.id)) {
        this.lastReload.set(connector.id, now);
        await reloadSlack();
      }
    } finally {
      this.checking = false;
    }
  }
}
