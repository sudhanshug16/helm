import { HubAppIdSchema } from "@helm/protocol";
import { Hono, type Context } from "hono";
import {
  APP_REPO_LIMITS,
  appRepoPath,
  ensureHookedBareRepo,
  gitBaseEnv,
  gitHookScriptPath,
  readRefOidFast,
  reconcileAppRepoUnlocked,
} from "../apps-git";
import { effectiveAppRole, isAdmin, isEditor, principalLabel, principalUser, type HubEnv } from "../auth";
import { withRepoLock, type HubContext } from "../context";
import { reconcileSetupRepoUnlocked, setupRepoPath } from "../setup-git";

/**
 * Git smart-HTTP server for per-app repositories and the company setup repository:
 *
 *   /git/apps/<appId>.git/*   — one bare repo per company app
 *   /git/setup.git/*          — the company setup repo
 *
 * Mounted BEFORE legacy `routes/git.ts` so `/git/apps/*` and `/git/setup.git/*`
 * are handled here while `/git/users/*` and `/git/org/shared.git/*` continue to
 * flow through `routes/git.ts` until A9 removes legacy paths.
 *
 * Security & consistency:
 * - Non-admins cannot read `waiting` or `recalled` app repos.
 * - Only editors/admins (never persons or cloud containers) may push.
 * - `POST /git-receive-pack` holds the per-repo lock (`withRepoLock`) across
 *   git execution + `pre-receive` validation + post-push SQLite indexing & `r<N>`
 *   tagging so concurrent `git push` and "Share from Helm" never race.
 */

type Target =
  | { kind: "app"; appId: string; repoRel: string; lockKey: string }
  | { kind: "setup"; repoRel: string; lockKey: string };

const ALLOWED_REST =
  /^\/(info\/refs|git-upload-pack|git-receive-pack|HEAD|objects\/info\/(alternates|http-alternates|packs)|objects\/[0-9a-f]{2}\/[0-9a-f]{38,62}|objects\/pack\/pack-[0-9a-f]{40,64}\.(pack|idx))$/;

function parseAppsGitPath(pathname: string): { target: Target; rest: string } | null {
  const setupMatch = /^\/git\/setup\.git(\/.*)?$/.exec(pathname);
  if (setupMatch) {
    return {
      target: { kind: "setup", repoRel: "setup.git", lockKey: "setup" },
      rest: setupMatch[1] ?? "/",
    };
  }
  const appMatch = /^\/git\/apps\/([^/]+)\.git(\/.*)?$/.exec(pathname);
  if (appMatch?.[1]) {
    const appId = appMatch[1];
    if (!HubAppIdSchema.safeParse(appId).success) return null;
    return {
      target: { kind: "app", appId, repoRel: `apps/${appId}.git`, lockKey: `app:${appId}` },
      rest: appMatch[2] ?? "/",
    };
  }
  return null;
}

const isPushRequest = (rest: string, query: string): boolean =>
  rest === "/git-receive-pack" || new URLSearchParams(query).get("service") === "git-receive-pack";

function challenge(): Response {
  return new Response("authentication required\n", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Helm Hub", charset="UTF-8"', "Content-Type": "text/plain" },
  });
}

function indexOfHeaderEnd(buf: Uint8Array): { at: number; len: number } | null {
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] === 10 && buf[i + 1] === 10) return { at: i, len: 2 };
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return { at: i, len: 4 };
  }
  return null;
}

function parseCgiBuffer(buf: Uint8Array): Response {
  const end = indexOfHeaderEnd(buf);
  if (!end) {
    return new Response("git http-backend produced no response\n", { status: 500 });
  }
  const headerText = new TextDecoder().decode(buf.subarray(0, end.at));
  const body = buf.subarray(end.at + end.len);
  const headers = new Headers();
  let status = 200;
  let statusText = "";
  for (const line of headerText.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (name.toLowerCase() === "status") {
      const sm = /^(\d{3})\s*(.*)$/.exec(value);
      if (sm?.[1]) {
        status = Number(sm[1]);
        statusText = sm[2] ?? "";
      }
    } else {
      headers.append(name, value);
    }
  }
  const noBody = status === 204 || status === 304;
  return new Response(noBody ? null : body, { status, statusText, headers });
}

async function readBoundedBody(req: Request, maxBytes: number): Promise<{ ok: true; data: Uint8Array } | { ok: false; response: Response }> {
  const declaredLen = Number.parseInt(req.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return {
      ok: false,
      response: new Response(`Push body exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.\n`, { status: 413 }),
    };
  }
  const reader = req.body?.getReader();
  if (!reader) return { ok: true, data: new Uint8Array(0) };
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return {
        ok: false,
        response: new Response(`Push body exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.\n`, { status: 413 }),
      };
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    out.set(ch, off);
    off += ch.byteLength;
  }
  return { ok: true, data: out };
}

export function gitAppRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();

  const handle = async (c: Context<HubEnv>) => {
    const url = new URL(c.req.url);
    const parsed = parseAppsGitPath(url.pathname);
    if (!parsed) return c.json({ error: "unknown repository" }, 404);
    const { target, rest } = parsed;
    if (!ALLOWED_REST.test(rest)) return c.json({ error: "unsupported git path" }, 404);

    const principal = ctx.auth.resolveRequest(c.req.raw);
    if (!principal) return challenge();
    c.set("principal", principal);

    const push = isPushRequest(rest, url.search.slice(1));

    let repoPath: string;
    let appLocks: string[] = [];
    if (target.kind === "app") {
      const existing = ctx.store.getHubApp(target.appId);
      appLocks = existing?.locks ?? [];
      if (push) {
        if (!isEditor(principal)) {
          return c.json({ error: "Only editors or admins can push to app repositories." }, 403);
        }
        if (existing?.recalled) {
          return c.json({ error: "This app was recalled by an admin. Bring it back explicitly before updating it." }, 403);
        }
      } else {
        if (!existing) {
          return c.json({ error: "App repository not found." }, 404);
        }
        if ((existing.state === "waiting" || existing.recalled) && !isAdmin(principal)) {
          return c.json({ error: "This app repository is not available." }, 403);
        }
      }
      repoPath = appRepoPath(ctx, target.appId);
    } else {
      // Company setup git contains admin-only items and locks, so git access (fetch and push) is admin-only.
      if (!isAdmin(principal)) {
        return c.json({ error: "Only admins can access the company setup repository through git." }, 403);
      }
      repoPath = setupRepoPath(ctx);
    }

    const req = c.req.raw;
    const isReceivePackPost = rest === "/git-receive-pack" && req.method === "POST";

    const buildEnv = (opts: {
      bodyLength?: number;
      activePrincipal?: typeof principal;
      activeLocks?: readonly string[];
    } = {}): Record<string, string> => {
      const p = opts.activePrincipal ?? principal;
      const effectiveLocks = opts.activeLocks ?? appLocks;
      const env: Record<string, string> = {
        ...gitBaseEnv(),
        GIT_PROJECT_ROOT: ctx.reposDir,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: `/${target.repoRel}${rest}`,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers.get("content-type") ?? "",
        REMOTE_USER: principalLabel(p),
        REMOTE_ADDR: "127.0.0.1",
        SERVER_PROTOCOL: "HTTP/1.1",
        HELM_GIT_HOOK_BUN: process.execPath,
        HELM_GIT_HOOK_SCRIPT: gitHookScriptPath(),
        HELM_GIT_HOOK_KIND: target.kind,
        HELM_GIT_HOOK_ROLE: effectiveAppRole(p),
        ...(target.kind === "app" && effectiveLocks.length > 0 ? { HELM_GIT_HOOK_APP_LOCKS: JSON.stringify(effectiveLocks) } : {}),
      };
      if (opts.bodyLength !== undefined) {
        env.CONTENT_LENGTH = String(opts.bodyLength);
      } else {
        const contentLength = req.headers.get("content-length");
        if (contentLength) env.CONTENT_LENGTH = contentLength;
      }
      const contentEncoding = req.headers.get("content-encoding");
      if (contentEncoding) env.HTTP_CONTENT_ENCODING = contentEncoding;
      const gitProtocol = req.headers.get("git-protocol");
      if (gitProtocol) env.GIT_PROTOCOL = gitProtocol;
      return env;
    };

    if (isReceivePackPost) {
      const bodyRead = await readBoundedBody(req, APP_REPO_LIMITS.maxPushBodyBytes);
      if (!bodyRead.ok) return bodyRead.response;

      return withRepoLock(ctx, target.lockKey, async () => {
        // Re-verify caller authentication, role, recall status, and app locks INSIDE the repo lock.
        const stillPrincipal = ctx.auth.resolveRequest(req);
        if (!stillPrincipal || !isEditor(stillPrincipal) || (target.kind === "setup" && !isAdmin(stillPrincipal))) {
          return c.json(
            {
              error:
                target.kind === "setup"
                  ? "Only admins can push to the company setup repository."
                  : "Only editors or admins can push.",
            },
            403,
          );
        }
        const stillUser = principalUser(stillPrincipal);

        ensureHookedBareRepo(repoPath);
        if (target.kind === "app") reconcileAppRepoUnlocked(ctx, target.appId);
        else reconcileSetupRepoUnlocked(ctx);

        let lockedAppLocks: readonly string[] = [];
        if (target.kind === "app") {
          const lockedExisting = ctx.store.getHubApp(target.appId);
          if (lockedExisting?.recalled) {
            return c.json(
              { error: "This app was recalled by an admin. Bring it back explicitly before updating it." },
              403,
            );
          }
          lockedAppLocks = lockedExisting?.locks ?? [];
        }

        const beforeMain = readRefOidFast(repoPath, "refs/heads/main");
        const proc = Bun.spawn(["git", "http-backend"], {
          env: buildEnv({
            bodyLength: bodyRead.data.byteLength,
            activePrincipal: stillPrincipal,
            activeLocks: lockedAppLocks,
          }),
          stdin: bodyRead.data,
          stdout: "pipe",
          stderr: "pipe",
        });

        const [stdoutBuf, stderrText, exitCode] = await Promise.all([
          new Response(proc.stdout).arrayBuffer().then((ab) => new Uint8Array(ab)),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if (exitCode !== 0 && stderrText.trim()) {
          ctx.log(`git http-backend (${target.repoRel}${rest}) exited ${exitCode}: ${stderrText.trim()}`);
        }

        const afterMain = readRefOidFast(repoPath, "refs/heads/main");
        if (afterMain && afterMain !== beforeMain) {
          if (target.kind === "app") {
            const { indexedReleases, app: indexedApp } = reconcileAppRepoUnlocked(ctx, target.appId, {
              authorId: stillUser?.id ?? null,
              authorName: stillUser?.name ?? "Admin",
              approvedBy: stillUser?.email ?? "The server's admin key",
            });
            const latestNum = indexedReleases.at(-1)?.number ?? indexedApp?.release ?? 0;
            ctx.auth.audit(c, `Pushed app ${indexedApp?.name ?? target.appId} via git (r${latestNum})`, {
              user: stillUser,
              detail: `${target.appId} · ${afterMain.slice(0, 12)}`,
            });
          } else {
            const indexed = reconcileSetupRepoUnlocked(ctx, {
              authorId: stillUser?.id ?? null,
              authorName: stillUser?.name ?? "Admin",
            });
            const latestNum = indexed.at(-1)?.number ?? 0;
            ctx.auth.audit(c, `Pushed company setup via git (r${latestNum})`, {
              user: stillUser,
              detail: afterMain.slice(0, 12),
            });
          }
        }

        return parseCgiBuffer(stdoutBuf);
      });
    }

    // Read-only or info/refs handshake.
    ensureHookedBareRepo(repoPath);
    const bodyBytes =
      req.method !== "GET" && req.method !== "HEAD" ? new Uint8Array(await req.arrayBuffer()) : undefined;
    const proc = Bun.spawn(["git", "http-backend"], {
      env: buildEnv({ bodyLength: bodyBytes?.byteLength }),
      stdin: bodyBytes,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdoutBuf, stderrText, exitCode] = await Promise.all([
      new Response(proc.stdout).arrayBuffer().then((ab) => new Uint8Array(ab)),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0 && stderrText.trim()) {
      ctx.log(`git http-backend (${target.repoRel}${rest}) exited ${exitCode}: ${stderrText.trim()}`);
    }
    return parseCgiBuffer(stdoutBuf);
  };

  app.all("/git/setup.git", handle);
  app.all("/git/setup.git/*", handle);
  app.all("/git/apps/*", handle);

  return app;
}
