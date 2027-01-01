import { afterAll, describe, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID } from "@helm/protocol";
import { deliverGithubPrEvents, extractGithubPrEventsFromWebhook } from "../integrations/github-pr-watcher";
import { cleanupDirs, startDaemon } from "./helpers";

afterAll(cleanupDirs);

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("GitHub PR integration & GithubPrWatcher", () => {
  test("auth resolution supports auto (PAT > env > gh), pat, and gh modes; PAT is write-only", async () => {
    let ghToken: string | undefined = "gho_from_cli_1234567890";
    const seenTokens: string[] = [];
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.startsWith("https://api.github.test")) {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        seenTokens.push(auth);
        if (target.endsWith("/user")) {
          const login = auth.includes("pat_secret") ? "pat-user" : auth.includes("env_tok") ? "env-user" : "gh-user";
          return jsonResponse({ login });
        }
        return jsonResponse({ error: "unexpected" }, 404);
      }
      return fetch(url, init);
    }) as typeof fetch;

    const t = await startDaemon({
      fetch: mockFetch,
      githubApiBaseUrl: "https://api.github.test",
      readGhToken: async () => ghToken,
      env: { GITHUB_TOKEN: "ghp_env_tok_1234567890" },
    });
    try {
      // Initially auto picks env over gh.
      const envTest = await t.rpc("integrations.github.test", {});
      expect(envTest).toEqual({ ok: true, authSource: "env", login: "env-user" });

      // Explicit authMode "gh" uses injected gh token reader.
      const ghTest = await t.rpc("integrations.github.test", { authMode: "gh" });
      expect(ghTest).toEqual({ ok: true, authSource: "gh", login: "gh-user" });

      // Saving a PAT via integrations.github.set makes PAT win in auto mode, never leaking raw PAT.
      const saved = await t.rpc("integrations.github.set", {
        config: { enabled: true, authMode: "auto" },
        pat: "github_pat_secret_999999999",
      });
      expect(JSON.stringify(saved)).not.toContain("github_pat_secret_999999999");
      expect(saved.config).toMatchObject({ enabled: true, authMode: "auto", tokenRef: "secret:github_pat" });
      expect(saved.status).toMatchObject({ configured: true, enabled: true, authSource: "pat" });

      const patTest = await t.rpc("integrations.github.test", {});
      expect(patTest).toEqual({ ok: true, authSource: "pat", login: "pat-user" });

      // Clearing PAT falls back to env; disabling gh + clearing PAT in pat mode yields none.
      await t.rpc("integrations.github.set", { config: { authMode: "pat" }, pat: null });
      const missingPat = await t.rpc("integrations.github.test", {});
      expect(missingPat).toMatchObject({ ok: false, authSource: "none" });

      ghToken = undefined;
      const missingGh = await t.rpc("integrations.github.test", { authMode: "gh" });
      expect(missingGh).toMatchObject({ ok: false, authSource: "none" });
      expect(seenTokens.length).toBeGreaterThanOrEqual(3);
    } finally {
      await t.stop();
    }
  });

  test("pollNow delivers comments/reviews, filters self & ignored logins, updates codexClean, dedupes with webhooks, and handles merge", async () => {
    let prMerged = false;
    let issueComments: unknown[] = [
      { id: 101, body: "Looks great overall, one small nit.", html_url: "https://github.com/acme/web/pull/55#issuecomment-101", created_at: "2026-12-26T09:00:00Z", user: { login: "alice" } },
      { id: 102, body: "Self note that must be ignored", html_url: "https://github.com/acme/web/pull/55#issuecomment-102", created_at: "2026-12-26T09:01:00Z", user: { login: "owner-gh" } },
      { id: 103, body: "Automated noise from bot", html_url: "https://github.com/acme/web/pull/55#issuecomment-103", created_at: "2026-12-26T09:02:00Z", user: { login: "noisy-bot" } },
      { id: 104, body: 'All clear.\n<!-- codex-review-state:v1 {"head_sha":"abc1234","clean":true} -->', html_url: "https://github.com/acme/web/pull/55#issuecomment-104", created_at: "2026-12-26T09:03:00Z", user: { login: "codex-bot" } },
    ];
    let reviewComments: unknown[] = [
      { id: 201, body: "Guard against null here", path: "src/index.ts", line: 42, commit_id: "abc1234def5678", html_url: "https://github.com/acme/web/pull/55#discussion_r201", created_at: "2026-12-26T09:04:00Z", user: { login: "bob" } },
    ];
    let reviews: unknown[] = [
      // Empty COMMENTED review wrapper should be skipped as noise.
      { id: 300, state: "COMMENTED", body: "", commit_id: "abc1234def5678", html_url: "https://github.com/acme/web/pull/55#pullrequestreview-300", submitted_at: "2026-12-26T09:04:05Z", user: { login: "bob" } },
      { id: 301, state: "CHANGES_REQUESTED", body: "Please handle the timeout case.", commit_id: "abc1234def5678", html_url: "https://github.com/acme/web/pull/55#pullrequestreview-301", submitted_at: "2026-12-26T09:05:00Z", user: { login: "carol" } },
    ];

    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (!target.startsWith("https://api.github.test")) return fetch(url, init);
      const u = new URL(target);
      if (u.pathname === "/user") return jsonResponse({ login: "owner-gh" });
      if (u.pathname === "/repos/acme/web/pulls/55") {
        return jsonResponse({
          number: 55,
          title: "Refactor auth middleware",
          state: prMerged ? "closed" : "open",
          draft: false,
          merged: prMerged,
          merged_at: prMerged ? "2026-12-26T10:00:00Z" : null,
          merged_by: prMerged ? { login: "alice" } : null,
          merge_commit_sha: prMerged ? "fedcba987654" : null,
          html_url: "https://github.com/acme/web/pull/55",
          head: { sha: "abc1234def5678", ref: "refactor-auth" },
          base: { ref: "main" },
        });
      }
      if (u.pathname === "/repos/acme/web/issues/55/comments") return jsonResponse(issueComments);
      if (u.pathname === "/repos/acme/web/pulls/55/comments") return jsonResponse(reviewComments);
      if (u.pathname === "/repos/acme/web/pulls/55/reviews") return jsonResponse(reviews);
      return jsonResponse({ message: "not found" }, 404);
    }) as typeof fetch;

    const t = await startDaemon({
      fetch: mockFetch,
      githubApiBaseUrl: "https://api.github.test",
      readGhToken: async () => undefined,
      config: { github: { reviewerLogin: "codex-bot" } },
      script: [{ text: "Acknowledged PR update." }],
    });
    try {
      const { core } = t.daemon;
      await t.rpc("integrations.github.set", {
        config: {
          enabled: true,
          authMode: "pat",
          autoWake: true,
          autoShipOnMerge: true,
          wakeOnMerge: true,
          ignoreSelf: true,
          ignoreLogins: ["noisy-bot"],
        },
        pat: "ghp_valid_test_token_123456",
      });

      const task = core.createTask({
        title: "Refactor auth",
        status: "working",
      });
      core.updateTask(task.id, {
        pr: {
          repo: "acme/web",
          number: 55,
          url: "https://github.com/acme/web/pull/55",
          headSha: "abc1234def5678",
          ciStatus: "passed",
          codexClean: false,
          hasUxChanges: false,
          screenshotsAttached: false,
          deployStatus: "none",
        },
      });
      core.moveTaskStatus(task.id, "in_review");
      const chat = core.createThread({
        roleId: DEFAULT_MAIN_AGENT_ID,
        kind: "side_chat",
        title: "Auth PR",
        taskId: task.id,
      });
      const { link } = core.attachThreadLink({
        threadId: chat.id,
        kind: "github_pr",
        externalId: "acme/web#55",
        url: "https://github.com/acme/web/pull/55",
        status: "open",
        watchEnabled: true,
      });

      // Simulate ic:101 ALREADY delivered via webhook before the first poll -> poll must NOT duplicate it!
      const webhookEvents = extractGithubPrEventsFromWebhook("issue_comment", {
        action: "created",
        repository: { full_name: "acme/web" },
        sender: { login: "alice" },
        issue: { number: 55, pull_request: {} },
        comment: { id: 101, body: "Looks great overall, one small nit.", html_url: "https://github.com/acme/web/pull/55#issuecomment-101", user: { login: "alice" } },
      });
      const firstDelivery = deliverGithubPrEvents({ core, chats: t.daemon.triggerEvents, events: webhookEvents, selfLogin: "owner-gh" });
      expect(firstDelivery.delivered).toBe(1);

      const poll1 = await t.rpc("integrations.github.poll", {});
      expect(poll1.checked).toBe(1);
      // Delivered: ic:104 (codex-bot), rc:201 (bob), rv:301 (carol).
      // Skipped: ic:101 (already seen via webhook), ic:102 (selfLogin), ic:103 (ignoreLogins), rv:300 (empty COMMENTED).
      expect(poll1.delivered).toBe(3);

      // codex-bot's clean marker updated task.pr.codexClean!
      expect(core.tasks.get(task.id)!.pr!.codexClean).toBe(true);

      const watcherMsgs = core.listThreadMessages(chat.id).items.filter((m) => m.authorId === "github-pr-watcher");
      expect(watcherMsgs).toHaveLength(4); // 1 from webhook + 3 from poll
      expect(watcherMsgs.some((m) => m.content.includes("Looks great overall"))).toBe(true);
      expect(watcherMsgs.some((m) => m.content.includes("Guard against null here") && m.content.includes("src/index.ts:42"))).toBe(true);
      expect(watcherMsgs.some((m) => m.content.includes("Please handle the timeout case"))).toBe(true);
      expect(watcherMsgs.some((m) => m.content.includes("Self note"))).toBe(false);
      expect(watcherMsgs.some((m) => m.content.includes("Automated noise"))).toBe(false);

      // Second poll with no new events delivers 0 duplicates.
      const poll2 = await t.rpc("integrations.github.poll", {});
      expect(poll2.checked).toBe(1);
      expect(poll2.delivered).toBe(0);

      // Wait for active runs to finish before merge.
      for (const run of core.listActiveRuns().filter((r) => r.threadId === chat.id)) {
        await t.daemon.runtime.waitForRun(run.id);
      }

      // Now PR merges and poller detects `merged_at` -> marks link merged + watchEnabled=false, ships task, wakes chat.
      prMerged = true;
      const poll3 = await t.rpc("integrations.github.poll", {});
      expect(poll3.checked).toBe(1);
      expect(poll3.delivered).toBe(1);

      const mergedLink = core.getThreadLink(link.id)!;
      expect(mergedLink.status).toBe("merged");
      expect(mergedLink.watchEnabled).toBe(false);
      expect(mergedLink.meta.merged).toBe(true);
      expect(core.tasks.get(task.id)!.status).toBe("shipped");

      const allWatcherMsgs = core.threads.transcript(chat.id).filter((m) => m.authorId === "github-pr-watcher");
      expect(allWatcherMsgs).toHaveLength(5);
      expect(allWatcherMsgs.at(-1)!.content).toContain("was merged by @alice into main");

      // A late webhook for the same merge never double-notifies (`pr_merged:55` already seen).
      const lateMerge = deliverGithubPrEvents({
        core,
        chats: t.daemon.triggerEvents,
        events: extractGithubPrEventsFromWebhook("pull_request", {
          action: "closed",
          repository: { full_name: "acme/web" },
          sender: { login: "alice" },
          pull_request: { number: 55, merged: true, html_url: "https://github.com/acme/web/pull/55" },
        }),
      });
      expect(lateMerge.delivered).toBe(0);

      for (const run of core.listActiveRuns().filter((r) => r.threadId === chat.id)) {
        await t.daemon.runtime.waitForRun(run.id);
      }
    } finally {
      await t.stop();
    }
  });

  test("per-link poll errors are isolated and recorded in pod-local watch state", async () => {
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (!target.startsWith("https://api.github.test")) return fetch(url, init);
      const u = new URL(target);
      if (u.pathname === "/user") return jsonResponse({ login: "owner-gh" });
      if (u.pathname === "/repos/acme/broken/pulls/1") return jsonResponse({ message: "Not Found" }, 404);
      if (u.pathname === "/repos/acme/good/pulls/2") {
        return jsonResponse({ number: 2, title: "Healthy PR", state: "open", draft: false, merged: false, head: { sha: "1112223" } });
      }
      if (u.pathname.startsWith("/repos/acme/good/")) return jsonResponse([]);
      return jsonResponse({}, 404);
    }) as typeof fetch;

    const t = await startDaemon({
      fetch: mockFetch,
      githubApiBaseUrl: "https://api.github.test",
      readGhToken: async () => undefined,
    });
    try {
      const { core } = t.daemon;
      await t.rpc("integrations.github.set", {
        config: { enabled: true, authMode: "pat", autoWake: false },
        pat: "ghp_good_pat_1234567890",
      });
      const chat = core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, kind: "side_chat", title: "PRs" });
      const broken = core.attachThreadLink({ threadId: chat.id, kind: "github_pr", externalId: "acme/broken#1" }).link;
      const good = core.attachThreadLink({ threadId: chat.id, kind: "github_pr", externalId: "acme/good#2" }).link;

      const polled = await t.rpc("integrations.github.poll", {});
      expect(polled.checked).toBe(1);
      expect(core.getThreadLink(broken.id)!.lastError).toContain("404");
      expect(core.getThreadLink(good.id)!.lastError).toBeUndefined();
      expect(core.getThreadLink(good.id)!.title).toBe("Healthy PR");
    } finally {
      await t.stop();
    }
  });
});
