/**
 * Pure-Node persistent storage for per-origin site permissions (`<userData>/permissions.json`)
 * and the in-memory diagnostic permission activity ring buffer.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  defaultSiteDecision,
  normalizePermissionOrigin,
  type PermissionActivityEntry,
  type SiteCapability,
  type SitePermissionDecision,
  type SitePermissionRule,
} from "../src/lib/permissions";
import { diag } from "./diagnostics";

const MAX_ACTIVITY = 60;

interface PersistedPermissionsFile {
  version: 1;
  sites: Record<string, SitePermissionRule>;
}

export class PermissionsStore {
  private readonly filePath: string;
  private sites = new Map<string, SitePermissionRule>();
  private activity: PermissionActivityEntry[] = [];
  private seq = 0;

  constructor(userDataDir: string) {
    this.filePath = join(userDataDir, "permissions.json");
    this.load();
  }

  private load(): void {
    try {
      if (!existsSync(this.filePath)) return;
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PersistedPermissionsFile>;
      if (raw?.sites && typeof raw.sites === "object") {
        for (const [key, entry] of Object.entries(raw.sites)) {
          const origin = normalizePermissionOrigin(entry?.origin || key);
          if (!origin || !entry?.rules) continue;
          this.sites.set(origin, {
            origin,
            rules: { ...entry.rules },
            updatedAt: entry.updatedAt || new Date().toISOString(),
          });
        }
      }
    } catch {
      /* corrupt file starts fresh */
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const payload: PersistedPermissionsFile = {
        version: 1,
        sites: Object.fromEntries(this.sites.entries()),
      };
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
      renameSync(tmp, this.filePath);
    } catch (error) {
      // The rule still applies in memory until Helm quits.
      diag.warn("permissions", "could not save site permissions", { error });
    }
  }

  getRule(origin: string, capability: SiteCapability): SitePermissionDecision {
    const norm = normalizePermissionOrigin(origin);
    const explicit = norm ? this.sites.get(norm)?.rules[capability] : undefined;
    return explicit ?? defaultSiteDecision(capability);
  }

  setRule(origin: string, capability: SiteCapability, decision: SitePermissionDecision): SitePermissionRule[] {
    const norm = normalizePermissionOrigin(origin);
    if (!norm) return this.listSites();
    const existing = this.sites.get(norm) ?? { origin: norm, rules: {}, updatedAt: new Date().toISOString() };
    const nextRules = { ...existing.rules };
    if (decision === defaultSiteDecision(capability)) {
      delete nextRules[capability];
    } else {
      nextRules[capability] = decision;
    }
    if (Object.keys(nextRules).length === 0) {
      this.sites.delete(norm);
    } else {
      this.sites.set(norm, { origin: norm, rules: nextRules, updatedAt: new Date().toISOString() });
    }
    this.save();
    return this.listSites();
  }

  resetSite(origin: string): SitePermissionRule[] {
    const norm = normalizePermissionOrigin(origin);
    if (norm && this.sites.delete(norm)) this.save();
    return this.listSites();
  }

  clearAllSites(): SitePermissionRule[] {
    if (this.sites.size > 0) {
      this.sites.clear();
      this.save();
    }
    return [];
  }

  listSites(): SitePermissionRule[] {
    return [...this.sites.values()].sort((a, b) => a.origin.localeCompare(b.origin));
  }

  recordActivity(entry: Omit<PermissionActivityEntry, "id" | "timestamp">): PermissionActivityEntry {
    const full: PermissionActivityEntry = {
      id: `perm_${Date.now()}_${++this.seq}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.activity.unshift(full);
    if (this.activity.length > MAX_ACTIVITY) this.activity.length = MAX_ACTIVITY;
    return full;
  }

  listActivity(): PermissionActivityEntry[] {
    return [...this.activity];
  }

  clearActivity(): PermissionActivityEntry[] {
    this.activity = [];
    return [];
  }
}
