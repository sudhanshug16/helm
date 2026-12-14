import type { RiskClass } from "@helm/protocol";
import { z } from "zod";
import type { HelmTool, ToolRegistry } from "../agents/tool-registry";
import type { SlackWorkspaceClient } from "./client";

const Workspace = z.string().trim().min(1).optional()
  .describe("Slack workspace: team id, domain (acme), URL, or name. Default: the most recently active workspace.");
const Target = z.string().trim().min(1)
  .describe("Slack message/thread URL, channel (#general or C…), DM (@handle, email, U…)");

/** Read tools: auto-approved (`read` risk) and advertised as read-only. */
export const SLACK_READ_TOOLS = [
  "slack_workspaces", "slack_channels", "slack_users", "slack_read", "slack_search", "slack_unreads",
  "slack_file_download", "slack_drafts_list", "slack_scheduled_list", "slack_canvas_read",
] as const;
/** Side-effecting tools: policy-gated. */
export const SLACK_WRITE_TOOLS = [
  "slack_send", "slack_edit", "slack_delete", "slack_react", "slack_draft_write", "slack_scheduled_cancel",
  "slack_channel_manage", "slack_canvas_write",
] as const;

/**
 * Helm-native Slack tools backed by the owner's signed-in Helm Desktop Slack
 * session (or the Events connector's bot token). Registered in the canonical
 * tool registry, so every Helm agent and the `/mcp` server get the same
 * surface: reads are auto-approved, writes go through the policy engine.
 */
export function registerSlackTools(reg: ToolRegistry, client: SlackWorkspaceClient): void {
  const enabled = () => client.session.available;
  const disabledMessage = "Slack is not connected. Sign in to Slack in Helm (Settings → Integrations → Slack Workspace Tools) to use Slack tools.";
  const read = <I>(tool: Omit<HelmTool<I>, "readOnly" | "riskClass" | "enabled">) =>
    reg.register<I>({
      ...tool,
      readOnly: true,
      riskClass: "read",
      // Matches legacy `slack.read_*` patterns on existing roles (e.g. default Orchestrator) without granting writes.
      policyAlias: (primary) => primary.replace(/^slack\./, "slack.read_"),
      enabled,
      disabledMessage,
    });
  const write = <I>(tool: Omit<HelmTool<I>, "readOnly" | "enabled"> & { riskClass: RiskClass | ((input: I) => RiskClass | undefined) }) =>
    reg.register<I>({ ...tool, readOnly: false, enabled, disabledMessage });

  read({
    name: "slack_workspaces",
    title: "Slack workspaces",
    description: "List the Slack workspaces Helm can act in (from the owner's Helm browser session) and who you are in each. Pass test: true to verify each session with auth.test.",
    input: z.object({ test: z.boolean().default(false) }),
    policyName: "slack.workspaces",
    run: async (i) => {
      const status = client.session.status();
      return { ...status, ...(i.test ? { test: await client.testAll() } : {}) };
    },
  });

  read({
    name: "slack_channels",
    title: "Slack channels",
    description: "List Slack channels you are a member of (filter with query). types: comma list of public_channel, private_channel, mpim, im.",
    input: z.object({
      workspace: Workspace,
      query: z.string().optional(),
      types: z.string().optional(),
      limit: z.number().int().min(1).max(1000).default(100),
      includeArchived: z.boolean().default(false),
    }),
    policyName: "slack.channels",
    target: (i) => i.workspace ?? "",
    run: (i) => client.listChannels(i),
  });

  read({
    name: "slack_users",
    title: "Slack users",
    description: "Look up Slack users: pass user (@handle, email, or U… id) for one profile, or query to search the directory by name, handle, title or email.",
    input: z.object({
      workspace: Workspace,
      user: z.string().trim().min(1).optional(),
      query: z.string().optional(),
      limit: z.number().int().min(1).max(500).default(50),
    }),
    policyName: "slack.users",
    target: (i) => i.user ?? i.query ?? "",
    run: (i) => (i.user ? client.getUser({ workspace: i.workspace, user: i.user }) : client.listUsers(i)),
  });

  read({
    name: "slack_read",
    title: "Read Slack",
    description:
      "Read Slack messages with author names resolved. target: a message URL (reads that message, plus its thread if it has replies unless single: true), " +
      "a thread URL or threadTs (whole thread), or a channel / #name / @user DM (recent history, oldest first). Set downloadFiles to save attachments locally.",
    input: z.object({
      workspace: Workspace,
      target: Target,
      ts: z.string().optional().describe("Message ts in the target channel"),
      threadTs: z.string().optional().describe("Read this thread in the target channel"),
      single: z.boolean().default(false).describe("Only the one message, not its thread"),
      limit: z.number().int().min(1).max(200).default(50),
      oldest: z.string().optional().describe("Only messages after this ts"),
      latest: z.string().optional().describe("Only messages before this ts"),
      downloadFiles: z.boolean().default(false),
    }),
    policyName: "slack.read",
    target: (i) => i.target,
    run: (i) => client.readMessages(i),
  });

  read({
    name: "slack_search",
    title: "Search Slack",
    description: "Search Slack messages and/or files with Slack search syntax. channel / from add in:#channel / from:@user. scope: messages (default), files, all.",
    input: z.object({
      workspace: Workspace,
      query: z.string().trim().min(1),
      scope: z.enum(["all", "messages", "files"]).default("messages"),
      channel: z.string().optional(),
      from: z.string().optional(),
      limit: z.number().int().min(1).max(100).default(20),
      sort: z.enum(["timestamp", "score"]).default("timestamp"),
      downloadFiles: z.boolean().default(false),
    }),
    policyName: "slack.search",
    target: (i) => i.query,
    run: (i) => client.search(i),
  });

  read({
    name: "slack_unreads",
    title: "Slack unreads",
    description: "Channels and DMs with unread messages (mentions and DMs first) and their newest unread messages.",
    input: z.object({
      workspace: Workspace,
      limit: z.number().int().min(1).max(50).default(15),
      messagesPerChannel: z.number().int().min(0).max(20).default(3),
    }),
    policyName: "slack.unreads",
    target: (i) => i.workspace ?? "",
    run: (i) => client.listUnreads(i),
  });

  read({
    name: "slack_file_download",
    title: "Download Slack file",
    description: "Download a Slack file (by fileId, or a files.slack.com url_private) to the pod (<data dir>/slack-files, 25 MB cap). Returns the local path and a text preview for text/code files.",
    input: z.object({
      workspace: Workspace,
      fileId: z.string().trim().min(1).optional(),
      urlPrivate: z.string().url().optional(),
      filename: z.string().trim().min(1).max(200).optional(),
    }).refine((i) => !!(i.fileId || i.urlPrivate), { message: "Pass fileId or urlPrivate" }),
    policyName: "slack.file_download",
    target: (i) => i.fileId ?? i.urlPrivate ?? "",
    run: (i) => client.downloadFile(i),
  });

  read({
    name: "slack_drafts_list",
    title: "Slack drafts",
    description: "List the owner's Slack-native drafts (browser session only).",
    input: z.object({ workspace: Workspace, limit: z.number().int().min(1).max(200).default(50) }),
    policyName: "slack.drafts_list",
    run: (i) => client.listDrafts(i),
  });

  read({
    name: "slack_scheduled_list",
    title: "Slack scheduled messages",
    description: "List scheduled Slack messages, optionally in one channel.",
    input: z.object({ workspace: Workspace, channel: z.string().optional(), limit: z.number().int().min(1).max(100).default(50) }),
    policyName: "slack.scheduled_list",
    target: (i) => i.channel ?? "",
    run: (i) => client.listScheduled(i),
  });

  read({
    name: "slack_canvas_read",
    title: "Read Slack canvas",
    description: "Read a Slack canvas as Markdown (canvas URL or F… id).",
    input: z.object({ workspace: Workspace, canvas: z.string().trim().min(1), maxChars: z.number().int().min(100).max(200_000).default(20_000) }),
    policyName: "slack.canvas_read",
    target: (i) => i.canvas,
    run: (i) => client.readCanvas(i),
  });

  /* ------------------------------ writes ------------------------------ */

  write({
    name: "slack_send",
    title: "Send Slack message",
    description:
      "Send a Slack message as the owner (Markdown is converted to Slack mrkdwn). target: channel, #name, @user DM, or a message URL to reply in its thread. " +
      "postAt (ISO or unix seconds) schedules it; attachments are local file paths on the pod uploaded with the message.",
    input: z.object({
      workspace: Workspace,
      target: Target,
      text: z.string().min(1).max(40_000),
      threadTs: z.string().optional(),
      replyBroadcast: z.boolean().optional(),
      postAt: z.union([z.string(), z.number()]).optional(),
      attachments: z.array(z.string().min(1)).max(10).optional(),
      blocks: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
      unfurlLinks: z.boolean().optional(),
    }),
    policyName: "slack.send",
    riskClass: "external_comms",
    target: (i) => i.target,
    run: (i) => client.sendMessage(i),
  });

  write({
    name: "slack_edit",
    title: "Edit Slack message",
    description: "Edit one of the owner's Slack messages (message URL, or channel + ts).",
    input: z.object({ workspace: Workspace, target: Target, ts: z.string().optional(), text: z.string().min(1).max(40_000) }),
    policyName: "slack.edit",
    riskClass: "external_comms",
    target: (i) => i.target,
    run: (i) => client.editMessage(i),
  });

  write({
    name: "slack_delete",
    title: "Delete Slack message",
    description: "Delete one of the owner's Slack messages (message URL, or channel + ts).",
    input: z.object({ workspace: Workspace, target: Target, ts: z.string().optional() }),
    policyName: "slack.delete",
    riskClass: "external_comms",
    target: (i) => i.target,
    run: (i) => client.deleteMessage(i),
  });

  write({
    name: "slack_react",
    title: "React in Slack",
    description: "Add or remove an emoji reaction (thumbsup or :thumbsup:) on a Slack message.",
    input: z.object({
      workspace: Workspace,
      target: Target,
      ts: z.string().optional(),
      emoji: z.string().trim().min(1).max(100),
      action: z.enum(["add", "remove"]).default("add"),
    }),
    policyName: "slack.react",
    riskClass: "external_comms",
    target: (i) => i.target,
    run: (i) => client.react(i),
  });

  write({
    name: "slack_draft_write",
    title: "Write Slack draft",
    description: "Create, update or delete a Slack-native draft that appears in the owner's Slack composer (browser session only). Nothing is sent.",
    input: z.object({
      workspace: Workspace,
      action: z.enum(["create", "update", "delete"]),
      target: Target.optional(),
      threadTs: z.string().optional(),
      draftId: z.string().optional(),
      text: z.string().max(40_000).optional(),
    }),
    policyName: "slack.draft_write",
    riskClass: "low_write",
    target: (i) => i.target ?? i.draftId ?? "",
    run: (i) => client.manageDraft(i),
  });

  write({
    name: "slack_scheduled_cancel",
    title: "Cancel scheduled Slack message",
    description: "Cancel a scheduled Slack message (ids from slack_scheduled_list).",
    input: z.object({ workspace: Workspace, channel: z.string().trim().min(1), scheduledMessageId: z.string().trim().min(1) }),
    policyName: "slack.scheduled_cancel",
    riskClass: "low_write",
    target: (i) => `${i.channel}:${i.scheduledMessageId}`,
    run: (i) => client.cancelScheduled(i),
  });

  write({
    name: "slack_channel_manage",
    title: "Manage Slack channel",
    description: "Create a Slack channel (optionally private, inviting users) or invite users (@handle, email or U… id) to a channel.",
    input: z.object({
      workspace: Workspace,
      action: z.enum(["create", "invite"]),
      name: z.string().optional(),
      isPrivate: z.boolean().optional(),
      channel: z.string().optional(),
      users: z.array(z.string().min(1)).max(100).optional(),
    }),
    policyName: "slack.channel_manage",
    riskClass: "external_comms",
    target: (i) => i.channel ?? i.name ?? "",
    run: (i) => client.manageChannel(i),
  });

  write({
    name: "slack_canvas_write",
    title: "Write Slack canvas",
    description:
      "Create a Slack canvas from Markdown (standalone, or in a channel with an app token), or edit one: operation insert_at_end (default), insert_at_start, " +
      "insert_after / insert_before / delete (need sectionId), replace, or rename (title).",
    input: z.object({
      workspace: Workspace,
      action: z.enum(["create", "edit"]),
      title: z.string().max(300).optional(),
      markdown: z.string().max(200_000).optional(),
      canvas: z.string().optional(),
      operation: z.enum(["insert_at_end", "insert_at_start", "insert_after", "insert_before", "replace", "delete", "rename"]).optional(),
      sectionId: z.string().optional(),
      channel: z.string().optional(),
    }),
    policyName: "slack.canvas_write",
    riskClass: "external_comms",
    target: (i) => i.canvas ?? i.channel ?? i.title ?? "",
    run: (i) => client.writeCanvas(i),
  });
}
