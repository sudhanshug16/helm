import { expect, test } from "bun:test";
import { redactChatDebugText, redactText } from "../redact";

test("ordinary sentences and names keep their words", () => {
  for (const text of [
    "Basic information about the trip", "Basic Information", "Basic setup", "The plan is basic", "Basic HTML", "basic training tips",
    "Bearer bonds are old", "the bearer token works", "npm_config_registry", "Look at pat_answers now", "hk_settings_page", "helm_task_list",
  ]) {
    expect(redactText(text)).toBe(text);
    expect(redactChatDebugText(text)).toBe(text);
  }
});

test("credentials behind the same words still go", () => {
  for (const [text, secret] of [
    ["Basic dXNlcjpwYXNz", "dXNlcj"], ["Basic YWxhZGRpbjpvcGVuc2VzYW1l and more", "YWxhZG"], ["Bearer abc123def456", "abc123"],
    ["Authorization: Bearer secretword", "secretword"], ["Authorization: Basic cut", "cut"], ["npm_aB3dE5gH7jK9", "aB3dE5"], ["hk_9f8e7d6c5b4a", "9f8e7d"],
  ] as const) {
    expect(redactText(text)).not.toContain(secret);
    expect(redactChatDebugText(text)).not.toContain(secret);
  }
});
