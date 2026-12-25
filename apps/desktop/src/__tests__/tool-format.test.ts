import { describe, expect, test } from "bun:test";
import { formatToolCall } from "../lib/tool-format";

describe("formatToolCall", () => {
  test("unwraps acp.execute + MCP Tool envelopes from full objects and truncated inputLine", () => {
    // Full nested object: acp.execute -> MCP Tool mcp_call -> t3_thread_read
    expect(formatToolCall({
      tool: "acp.execute",
      input: {
        title: "MCP Tool mcp_call",
        input: {
          Arguments: {
            server: "t3-code",
            tool: "t3_thread_read",
            arguments: { threadId: "t3_abc123" },
          },
        },
      },
      status: "running",
    })).toEqual({
      verb: "Checking T3 thread",
      detail: "t3_abc123",
      kind: "t3",
    });

    // Truncated inputLine: acp.execute + helm_task_comment with task_id visible
    expect(formatToolCall({
      tool: "acp.execute",
      input: null,
      inputLine: 'title: MCP Tool helm_task_comment, input: {"Arguments":{"task_id":"T-512","body":"Fixed…',
      status: "succeeded",
    })).toEqual({
      verb: "Commented on task",
      detail: "T-512",
      kind: "task",
    });

    // Truncated inputLine: acp.execute + mcp_call cut off before inner tool name — never leaks raw ACP/MCP/JSON
    const truncated = formatToolCall({
      tool: "acp.execute",
      input: null,
      inputLine: 'title: MCP Tool mcp_call, input: {"Arguments":{"arguments":…',
      status: "succeeded",
    });
    expect(truncated).toEqual({ verb: "Called tool", kind: "generic" });
    expect(truncated.detail).toBeUndefined();
    expect(truncated.verb).not.toContain("acp");
    expect(truncated.verb).not.toContain("MCP");

    // Truncated inputLine: mcp_t3-code_tool_call with ToolName visible, detail truncated mid-string
    const t3Truncated = formatToolCall({
      tool: "acp.execute",
      input: null,
      inputLine: 'title: MCP Tool mcp_t3-code_tool_call, input: {"ToolName":"t3_thread_send","Arguments":{"thread_id":"thr_unfin…',
      status: "running",
    });
    expect(t3Truncated).toEqual({
      verb: "Messaging T3 thread",
      kind: "t3",
    });
    expect(t3Truncated.detail).toBeUndefined();

    // Truncated inputLine where only `"name":"t3_thread_read"` appears: unwraps verb without leaking raw tool name as detail
    expect(formatToolCall({
      tool: "acp.execute",
      input: null,
      inputLine: 'title: MCP Tool mcp_call, input: {"Arguments":{"name":"t3_thread_read","arguments":…',
      status: "succeeded",
    })).toEqual({
      verb: "Checked T3 thread",
      kind: "t3",
    });
  });

  test("unwraps call_mcp_tool / mcp_t3-code_tool_call / tool_call with JSON-string arguments", () => {
    expect(formatToolCall({
      tool: "call_mcp_tool",
      input: {
        name: "mcp__slack__slack_post",
        arguments: '{"channel":"#releases","text":"v2.0 is live"}',
      },
      status: "succeeded",
    })).toEqual({
      verb: "Posted to Slack",
      detail: "#releases",
      kind: "slack",
    });

    expect(formatToolCall({
      tool: "mcp_t3-code_tool_call",
      input: {
        ToolName: "t3_thread_create",
        Arguments: { title: "Fix minimap preview" },
      },
      status: "succeeded",
    })).toEqual({
      verb: "Started T3 thread",
      detail: "Fix minimap preview",
      kind: "t3",
    });

    expect(formatToolCall({
      tool: "tool_call",
      input: {
        tool: "delegate_task",
        params: { summary: "Refactor sidebar" },
      },
      status: "running",
    })).toEqual({
      verb: "Starting T3 thread",
      detail: "Refactor sidebar",
      kind: "t3",
    });
  });

  test("maps file, shell, search, task, T3, Slack, and browser verbs with running vs settled tense", () => {
    expect(formatToolCall({ tool: "read_file", input: { path: "src/app.ts" }, status: "running" }))
      .toEqual({ verb: "Reading", detail: "src/app.ts", kind: "read" });
    expect(formatToolCall({ tool: "view_file_outline", input: { AbsolutePath: "/a/b/c/d/index.ts" }, status: "succeeded" }))
      .toEqual({ verb: "Read", detail: "c/d/index.ts", kind: "read" });

    expect(formatToolCall({ tool: "edit_file", input: { TargetFile: "apps/desktop/src/lib/tool-format.ts" }, status: "running" }))
      .toEqual({ verb: "Editing", detail: "src/lib/tool-format.ts", kind: "edit" });
    expect(formatToolCall({ tool: "replace_file_content", input: { patch: { filePath: "pkg/a.ts" } }, status: "succeeded" }))
      .toEqual({ verb: "Edited", detail: "pkg/a.ts", kind: "edit" });
    expect(formatToolCall({ tool: "write_file", input: { path: "README.md" }, status: "running" }))
      .toEqual({ verb: "Writing", detail: "README.md", kind: "edit" });
    expect(formatToolCall({ tool: "write_file", input: { path: "README.md" }, status: "succeeded" }))
      .toEqual({ verb: "Wrote", detail: "README.md", kind: "edit" });

    expect(formatToolCall({ tool: "bash", input: { command: "bun test" }, status: "running" }))
      .toEqual({ verb: "Running", detail: "bun test", kind: "run" });
    expect(formatToolCall({ tool: "run_command", input: { CommandLine: "git status" }, status: "succeeded" }))
      .toEqual({ verb: "Ran", detail: "git status", kind: "run" });
    expect(formatToolCall({ tool: "acp.execute", input: { cmd: "ls -la" }, status: "succeeded" }))
      .toEqual({ verb: "Ran", detail: "ls -la", kind: "run" });

    expect(formatToolCall({ tool: "grep_search", input: { Query: "ToolCallsGroup" }, status: "running" }))
      .toEqual({ verb: "Searching", detail: "ToolCallsGroup", kind: "search" });
    expect(formatToolCall({ tool: "find_by_name", input: { pattern: "*.tsx" }, status: "succeeded" }))
      .toEqual({ verb: "Searched", detail: "*.tsx", kind: "search" });
    expect(formatToolCall({ tool: "web_search", input: { query: "happy-dom" }, status: "succeeded" }))
      .toEqual({ verb: "Searched", detail: "happy-dom", kind: "search" });

    expect(formatToolCall({ tool: "helm_task_update", input: { taskKey: "T-42", title: "Ship it" }, status: "running" }))
      .toEqual({ verb: "Updating task", detail: "T-42", kind: "task" });
    expect(formatToolCall({ tool: "task_create", input: { title: "New card" }, status: "succeeded" }))
      .toEqual({ verb: "Created task", detail: "New card", kind: "task" });
    expect(formatToolCall({ tool: "task_get", input: { key: "T-7" }, status: "succeeded" }))
      .toEqual({ verb: "Checked task", detail: "T-7", kind: "task" });
    expect(formatToolCall({ tool: "task_list", input: {}, status: "succeeded" }))
      .toEqual({ verb: "Listed tasks", kind: "task" });

    expect(formatToolCall({ tool: "mcp_slack_slack_read", input: { channel: "#general" }, status: "running" }))
      .toEqual({ verb: "Reading Slack", detail: "#general", kind: "slack" });
    expect(formatToolCall({ tool: "slack_search", input: { query: "deploy" }, status: "succeeded" }))
      .toEqual({ verb: "Searched Slack", detail: "deploy", kind: "slack" });

    expect(formatToolCall({ tool: "browser_navigate", input: { url: "https://example.com" }, status: "running" }))
      .toEqual({ verb: "Browsing", detail: "https://example.com", kind: "browser" });
    expect(formatToolCall({ tool: "tab_list", input: {}, status: "succeeded" }))
      .toEqual({ verb: "Checked page", kind: "browser" });
  });

  test("humanizes unknown snake_case / dot.case tools and never exposes raw acp.execute or broken JSON", () => {
    expect(formatToolCall({ tool: "check_pr", input: { prNumber: 88 }, status: "succeeded" }))
      .toEqual({ verb: "Check pr", detail: "88", kind: "generic" });
    expect(formatToolCall({ tool: "github.create_pr", input: { title: "Add feature" }, status: "succeeded" }))
      .toEqual({ verb: "Github create pr", detail: "Add feature", kind: "generic" });
    expect(formatToolCall({ tool: "acp.execute", input: null, inputLine: '{"Arguments":{"nested":', status: "failed" }))
      .toEqual({ verb: "Ran", kind: "run" });
  });

  test("produces identical output for full input and toolInputLine-budgeted input, and truncates long details", () => {
    const full = formatToolCall({
      tool: "bash",
      input: { command: "cat a.log", note: "n".repeat(200) },
      status: "succeeded",
    });
    const budgeted = formatToolCall({
      tool: "bash",
      input: null,
      inputLine: `command: cat a.log, note: ${"n".repeat(33)}…`,
      status: "succeeded",
    });
    expect(budgeted).toEqual(full);
    expect(full).toEqual({ verb: "Ran", detail: "cat a.log", kind: "run" });

    const longCmd = formatToolCall({
      tool: "bash",
      input: { command: "echo " + "x".repeat(100) },
      status: "succeeded",
    });
    expect(longCmd.detail!.length).toBeLessThanOrEqual(64);
    expect(longCmd.detail!.endsWith("…")).toBe(true);

    const deepPath = formatToolCall({
      tool: "read_file",
      input: { path: "/Users/owner/workspace/repo/apps/desktop/src/components/ThreadMessages.tsx" },
      status: "succeeded",
    });
    expect(deepPath.detail).toBe("src/components/ThreadMessages.tsx");
  });
});
