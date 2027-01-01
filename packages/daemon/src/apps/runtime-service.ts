import { HelmCore, HelmError } from "@helm/core";
import {
  type AppId,
  type AppsActionInput,
  type AppsActionResult,
  type AppsAutoPageInput,
  type AppsAutoPageResult,
  type AppsCheckInput,
  type AppsCheckResult,
  type AppsConnectionsResult,
  type AppsPageInput,
  type AppsPageResult,
  type AppSummary,
  type AppDoc,
  type PageId,
  staticCheckApp,
} from "@helm/protocol";

const notReady = (feature: string): never => {
  throw new HelmError("unavailable", `${feature} is not available yet.`);
};

/**
 * Runtime service for executing app pages, actions, auto record pages,
 * connection matching, answer caching, changed-tool detection, and live checks.
 *
 * Stubbed in A1 with exact signatures; A4 owns the implementation of this file.
 */
export class AppRuntimeService {
  constructor(private readonly core: HelmCore) {}

  async page(_input: AppsPageInput, _signal?: AbortSignal): Promise<AppsPageResult> {
    return notReady("Running app pages");
  }

  async action(_input: AppsActionInput, _signal?: AbortSignal): Promise<AppsActionResult> {
    return notReady("Running app actions");
  }

  async autoPage(_input: AppsAutoPageInput, _signal?: AbortSignal): Promise<AppsAutoPageResult> {
    return notReady("Automatic record pages");
  }

  async promoteAutoPage(_input: { appId: AppId; connection: string; resource: string; kind: "list" | "detail" | "form" }): Promise<{
    summary: AppSummary;
    doc: AppDoc;
    pageId: PageId;
  }> {
    return notReady("Promoting an automatic record page");
  }

  async check(input: AppsCheckInput, _signal?: AbortSignal): Promise<AppsCheckResult> {
    const doc = input.doc ?? (input.appId ? this.core.apps.getDoc(input.appId) : undefined);
    if (!doc) throw new HelmError("not_found", input.appId ? `App ${input.appId} was not found.` : "Provide an appId or doc to check.");
    if (input.live) {
      return notReady("Live app source checking");
    }
    const res = staticCheckApp(doc, {
      requireConnections: input.requireConnections,
      requireCopy: input.requireCopy,
    });
    return {
      ok: res.ok,
      releaseReady: res.releaseReady,
      issues: res.issues,
      oneLineIssues: res.oneLineIssues,
      liveChecked: false,
    };
  }

  async connections(_input: { appId?: AppId; doc?: AppDoc }): Promise<AppsConnectionsResult> {
    return notReady("Inspecting app connections");
  }

  async recordHistory(_input: { connection: string; resource: string; recordId: string; limit?: number }, _signal?: AbortSignal): Promise<{
    items: { id: string; at: string; by: string; summary: string; details?: Record<string, unknown> }[];
  }> {
    return notReady("Record history");
  }

  async recordComments(_input: { connection: string; resource: string; recordId: string; addText?: string }, _signal?: AbortSignal): Promise<{
    items: { id: string; at: string; by: string; text: string }[];
  }> {
    return notReady("Record comments");
  }

  async flagIssue(_input: { appId: AppId; title: string; detail?: string; sourceId?: string; componentId?: string }): Promise<{
    issueId: string;
    queuedForHub: boolean;
  }> {
    return notReady("Reporting an app issue");
  }
}
