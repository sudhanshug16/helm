/**
 * @helm/protocol — the canonical contract shared by every Helm subsystem
 * (core, daemon, desktop, mobile, chrome-extension, android-control).
 *
 * Every export is a Zod schema plus a same-named TypeScript type, or a small
 * pure helper. No I/O, no runtime state beyond the monotonic ULID generator.
 */
export * from "./common";
export * from "./ids";
export * from "./projects";
export * from "./work-graph";
export * from "./policy";
export * from "./internal-model";
export * from "./acp";
export * from "./agents";
export * from "./models";
export * from "./memory";
export * from "./events";
export * from "./mesh";
export * from "./rpc";
export * from "./role-packs";
export * from "./skills";
export * from "./habits";
export * from "./updates";
export * from "./semver";
export * from "./stream";
export * from "./secret-requests";
export * from "./diagnostics";
export * from "./diag-log";
export * from "./debug-chat";
export * from "./t3-code";
export * from "./browser-workspace";
export * from "./dictation";
export * from "./clips";
export * from "./hub";
export * from "./automations";
export * from "./apps";
export * from "./apps-catalog";
export * from "./apps-validate";
export * from "./apps-ops";
export * from "./apps-runtime";
export * from "./studio";
export * from "./observability";
export * from "./sentry-envelope";
export * from "./activity";
