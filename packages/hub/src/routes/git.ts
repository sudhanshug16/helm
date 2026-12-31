import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { isAdmin, principalLabel, principalUser, type HubEnv } from "../auth";
import type { HubContext } from "../context";

/**
 * Built-in Git smart-HTTP server for automation repos.
 *
 *   /git/users/<userId>.git/*   — a user's personal automations repo
 *   /git/org/shared.git/*       — the org's shared automations repo
 *
 * Everybody pulls the org's repo, and only admins push to it: what is in it runs on everybody's computers. A personal
 * repo is for its user alone, also when an admin asks, for the same reason.
 *
 * Auth is HTTP Basic (any username; password = a Hub API key or the admin
 * key). The protocol itself is delegated to `git http-backend` (CGI).
 */

const USER_ID_RE = /^usr_[0-9A-Za-z]+$/;

export const userRepoPath = (ctx: HubContext, userId: string): string => join(ctx.reposDir, "users", `${userId}.git`);
export const orgRepoPath = (ctx: HubContext): string => join(ctx.reposDir, "org", "shared.git");

/** `git init --bare` + enable receive-pack, if the repo doesn't exist yet. */
export function ensureBareRepo(path: string): void {
  if (existsSync(join(path, "HEAD"))) return;
  mkdirSync(dirname(path), { recursive: true });
  const run = (args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { stdout: "ignore", stderr: "pipe", env: gitBaseEnv() });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString().trim()}`);
  };
  run(["init", "--bare", "--quiet", "--initial-branch=main", path]);
  run(["-C", path, "config", "http.receivepack", "true"]);
}

/** Minimal environment for git subprocesses: no inherited secrets, no user/system config surprises. */
function gitBaseEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    HOME: "/nonexistent",
  };
}

type RepoTarget = { kind: "user"; userId: string; repoRel: string } | { kind: "org"; repoRel: string };

function parseRepoPath(pathname: string): { target: RepoTarget; rest: string } | null {
  const m = /^\/git\/(users\/([^/]+)\.git|org\/shared\.git)(\/.*)?$/.exec(pathname);
  if (!m) return null;
  const rest = m[3] ?? "/";
  if (m[2] !== undefined) {
    if (!USER_ID_RE.test(m[2])) return null;
    return { target: { kind: "user", userId: m[2], repoRel: `users/${m[2]}.git` }, rest };
  }
  return { target: { kind: "org", repoRel: "org/shared.git" }, rest };
}

const isPushRequest = (rest: string, query: string): boolean =>
  rest === "/git-receive-pack" || new URLSearchParams(query).get("service") === "git-receive-pack";

/** Paths `git http-backend` serves; everything else is rejected before spawning. */
const ALLOWED_REST =
  /^\/(info\/refs|git-upload-pack|git-receive-pack|HEAD|objects\/info\/(alternates|http-alternates|packs)|objects\/[0-9a-f]{2}\/[0-9a-f]{38,62}|objects\/pack\/pack-[0-9a-f]{40,64}\.(pack|idx))$/;

function challenge(): Response {
  return new Response("authentication required\n", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Helm Hub", charset="UTF-8"', "Content-Type": "text/plain" },
  });
}

const indexOfHeaderEnd = (buf: Uint8Array): { at: number; len: number } | null => {
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] === 10 && buf[i + 1] === 10) return { at: i, len: 2 };
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return { at: i, len: 4 };
  }
  return null;
};

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** Read CGI headers off `stdout`, then stream the rest as the response body. */
async function cgiResponse(stdout: ReadableStream<Uint8Array>, onDone: () => Promise<string | null>): Promise<Response> {
  const reader = stdout.getReader();
  let buf: Uint8Array = new Uint8Array(0);
  let end: { at: number; len: number } | null = null;
  while (!end) {
    const { value, done } = await reader.read();
    if (done) break;
    buf = concat(buf, value);
    end = indexOfHeaderEnd(buf);
  }
  if (!end) {
    const err = await onDone();
    return new Response(`git http-backend produced no response${err ? `: ${err}` : ""}\n`, { status: 500 });
  }
  const headerText = new TextDecoder().decode(buf.subarray(0, end.at));
  const leftover = buf.subarray(end.at + end.len);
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
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (leftover.length > 0) controller.enqueue(leftover);
    },
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        controller.close();
        await onDone();
        return;
      }
      controller.enqueue(value);
    },
    async cancel() {
      await reader.cancel();
    },
  });
  const noBody = status === 204 || status === 304;
  return new Response(noBody ? null : body, { status, statusText, headers });
}

export function gitRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();

  app.all("/git/*", async (c) => {
    const url = new URL(c.req.url);
    const parsed = parseRepoPath(url.pathname);
    if (!parsed) return c.json({ error: "unknown repository" }, 404);
    const { target, rest } = parsed;
    if (!ALLOWED_REST.test(rest)) return c.json({ error: "unsupported git path" }, 404);

    const principal = ctx.auth.resolveRequest(c.req.raw);
    if (!principal) return challenge();
    c.set("principal", principal);

    const push = isPushRequest(rest, url.search.slice(1));
    let repoPath: string;
    if (target.kind === "user") {
      if (principalUser(principal)?.id !== target.userId) return c.json({ error: "forbidden" }, 403);
      repoPath = userRepoPath(ctx, target.userId);
    } else {
      if (push && !isAdmin(principal)) return c.json({ error: "only admins can push to the shared automations" }, 403);
      repoPath = orgRepoPath(ctx);
      if (push && c.req.method === "POST") {
        ctx.auth.audit(c, "Pushed to the shared automations");
      }
    }
    ensureBareRepo(repoPath);

    const req = c.req.raw;
    const env: Record<string, string> = {
      ...gitBaseEnv(),
      GIT_PROJECT_ROOT: ctx.reposDir,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: `/${target.repoRel}${rest}`,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers.get("content-type") ?? "",
      REMOTE_USER: principalLabel(principal),
      REMOTE_ADDR: "127.0.0.1",
      SERVER_PROTOCOL: "HTTP/1.1",
    };
    const contentLength = req.headers.get("content-length");
    if (contentLength) env.CONTENT_LENGTH = contentLength;
    const contentEncoding = req.headers.get("content-encoding");
    if (contentEncoding) env.HTTP_CONTENT_ENCODING = contentEncoding;
    const gitProtocol = req.headers.get("git-protocol");
    if (gitProtocol) env.GIT_PROTOCOL = gitProtocol;

    const proc = Bun.spawn(["git", "http-backend"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });

    // Pump the request body into the CGI's stdin concurrently with reading stdout. When the key stops meanwhile, or an
    // admin who pushes to the org's repo no longer is one, git sees the end of a push that is not complete, and changes nothing.
    const allowed = () => {
      const now = ctx.auth.resolveRequest(req);
      return now !== null && (target.kind === "user" || !push || isAdmin(now));
    };
    const incoming = req.method !== "GET" && req.method !== "HEAD" ? req.body?.getReader() : undefined;
    const forget = principal.kind === "user" ? ctx.auth.whenStopped(principal.keyId, () => void incoming?.cancel().catch(() => undefined)) : () => {};
    const pump = (async () => {
      try {
        for (let chunk = await incoming?.read(); chunk && !chunk.done && allowed(); chunk = await incoming?.read()) {
          proc.stdin.write(chunk.value);
          await proc.stdin.flush();
        }
      } catch {
        // client went away; let git see EOF
      } finally {
        forget();
        void incoming?.cancel().catch(() => undefined);
        try {
          await proc.stdin.end();
        } catch {
          // already closed
        }
      }
    })();

    let finished: Promise<string | null> | null = null;
    const onDone = (): Promise<string | null> => {
      finished ??= (async () => {
        await pump;
        const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
        if (code !== 0) {
          ctx.log(`git http-backend exited ${code} for ${target.repoRel}${rest}: ${stderr.trim()}`);
          return stderr.trim() || `exit ${code}`;
        }
        return null;
      })();
      return finished;
    };

    return cgiResponse(proc.stdout, onDone);
  });

  return app;
}
