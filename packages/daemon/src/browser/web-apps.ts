import type { HelmCore } from "@helm/core";
import { WEB_APPS_SETTING_KEY, WebApp, WebAppUpsertInput, ulid } from "@helm/protocol";

const sortApps = (apps: WebApp[]) => apps.sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt));

export class WebAppsStore {
  constructor(private readonly core: Pick<HelmCore, "settings" | "clock">) {}

  listApps(): WebApp[] {
    return sortApps(this.core.settings.get<WebApp[]>(WEB_APPS_SETTING_KEY, []));
  }

  upsertApp(raw: WebAppUpsertInput): { app: WebApp; apps: WebApp[] } {
    const input = WebAppUpsertInput.parse(raw);
    if (!["http:", "https:"].includes(new URL(input.url).protocol)) {
      throw new Error("Web Apps require an HTTP or HTTPS URL");
    }
    if (input.urlPatterns) {
      for (const pattern of input.urlPatterns) {
        try { new RegExp(pattern, "i"); } catch { throw new Error(`Invalid URL pattern regex: ${pattern}`); }
      }
    }
    const apps = this.listApps();
    const slug = input.name.normalize("NFKD").replace(/\p{Mark}/gu, "").toLowerCase()
      .replace(/[^a-z0-9]+/g, "-").slice(0, 64).replace(/^-|-$/g, "");
    const id = input.id ?? (slug && !apps.some((app) => app.id === slug) ? slug : `app_${ulid()}`);
    const previous = apps.find((app) => app.id === id);
    const urlPatterns = input.urlPatterns === null
      ? undefined
      : input.urlPatterns !== undefined
        ? (input.urlPatterns.length ? input.urlPatterns : undefined)
        : previous?.urlPatterns;
    const showInDock = input.showInDock ?? input.showInTray ?? previous?.showInDock ?? previous?.showInTray;
    const app = WebApp.parse({
      ...input,
      id,
      icon: input.icon === null ? undefined : input.icon ?? previous?.icon,
      urlPatterns,
      ...(showInDock !== undefined && { showInDock, showInTray: showInDock }),
      preloadOnStart: input.preloadOnStart ?? previous?.preloadOnStart,
      silentNotifications: input.silentNotifications ?? previous?.silentNotifications,
      order: input.order ?? previous?.order ?? 0,
      createdAt: previous?.createdAt ?? this.core.clock().toISOString(),
    });
    return { app, apps: this.core.settings.set(WEB_APPS_SETTING_KEY, sortApps([...apps.filter((item) => item.id !== id), app])) };
  }

  deleteApp(id: string): { ok: boolean; apps: WebApp[] } {
    const previous = this.listApps();
    const apps = previous.filter((app) => app.id !== id);
    const ok = apps.length < previous.length;
    if (ok) this.core.settings.set(WEB_APPS_SETTING_KEY, apps);
    return { ok, apps };
  }
}
