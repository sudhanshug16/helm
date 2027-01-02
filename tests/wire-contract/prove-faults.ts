#!/usr/bin/env bun
/**
 * Wave 0 / Part 2: Fault-injection proof for the wire contract suite.
 *
 * Copies `packages/` into a throwaway temp directory (never touching product code in the worktree),
 * injects 10 distinct faults one at a time, runs the targeted contract group against the mutated
 * helmd via `HELMD_CMD`, and verifies every single fault is caught by its SPECIFIC contract assertion
 * (never by a startup crash).
 */
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");

interface FaultSpec {
  readonly id: number;
  readonly name: string;
  readonly group: string;
  readonly file: string;
  readonly expectMatch: RegExp;
  readonly mutate: (src: string) => string;
  readonly checkCompletenessOnly?: boolean;
}

const FAULTS: FaultSpec[] = [
  {
    id: 1,
    name: "Unauthenticated /health leaks internal owner fields",
    group: "g1_health_auth.test.ts",
    file: "packages/daemon/src/server.ts",
    expectMatch: /Expected: undefined|health_unauth|GET \/health/,
    mutate: (s) => {
      const target = "if (!ownerInfo(c).ok) return c.json(base);";
      if (!s.includes(target)) throw new Error("target 1 not found");
      return s.replace(target, "if (false && !ownerInfo(c).ok) return c.json(base);");
    },
  },
  {
    id: 2,
    name: "Phone caller allowed to call mesh.devices.list (scope bypass)",
    group: "g1_health_auth.test.ts",
    file: "packages/daemon/src/rpc/access.ts",
    expectMatch: /mesh\.devices\.list|forbidden/,
    mutate: (s) => {
      const target = '"mesh.devices.list": COMPUTERS,';
      if (!s.includes(target)) throw new Error("target 2 not found");
      return s.replace(target, '"mesh.devices.list": ALL_DEVICES,');
    },
  },
  {
    id: 3,
    name: "Pairing exchange leaks meshToken to phones",
    group: "g1_health_auth.test.ts",
    file: "packages/daemon/src/server.ts",
    expectMatch: /meshToken|Expected: undefined|pair_exchange_phone/,
    mutate: (s) => {
      const target = '...(outcome.kind === "computer" ? { meshToken: this.config.meshToken } : {}),';
      if (!s.includes(target)) throw new Error("target 3 not found");
      return s.replace(target, "meshToken: this.config.meshToken,");
    },
  },
  {
    id: 4,
    name: "Unsigned POST /api/mesh/* accepted (HMAC verification bypassed)",
    group: "g1_health_auth.test.ts",
    file: "packages/daemon/src/server.ts",
    expectMatch: /unsigned must be 401/,
    mutate: (s) => {
      const target = 'if (!verifyBody(cfg.meshToken, text, c.req.header(SIGNATURE_HEADER) ?? null)) return { ok: false, res: c.json({ error: "invalid mesh signature" }, 401) };';
      if (!s.includes(target)) throw new Error("target 4 not found");
      return s.replace(target, "// bypassed verifyBody");
    },
  },
  {
    id: 5,
    name: "Undeclared new HTTP route missing from access-matrix table",
    group: "g1_health_auth.test.ts",
    file: "packages/daemon/src/server.ts",
    expectMatch: /undeclared-backdoor/,
    checkCompletenessOnly: true,
    mutate: (s) => {
      const target = 'app.get("/health", health);';
      if (!s.includes(target)) throw new Error("target 5 not found");
      return s.replace(target, `${target}\n    app.get("/api/undeclared-backdoor", (c) => c.text("oops"));`);
    },
  },
  {
    id: 6,
    name: "quietTime.set accepts invalid IANA timezone",
    group: "g2_core_crud_ws.test.ts",
    file: "packages/core/src/core.ts",
    expectMatch: /Expected: false|bad_request/,
    mutate: (s) => {
      const target = 'throw badRequest("quiet time requires a valid timezone");';
      if (!s.includes(target)) throw new Error("target 6 not found");
      return s.replace(target, "// skipped invalid timezone rejection");
    },
  },
  {
    id: 7,
    name: "WebSocket sinceSeq replay drops missed events on reconnect",
    group: "g2_core_crud_ws.test.ts",
    file: "packages/daemon/src/server.ts",
    expectMatch: /Timed out waiting for WS frame|replayedIds/,
    mutate: (s) => {
      const target = "const missed = frame.sinceSeq === undefined ? [] : this.hub.replay(frame.sinceSeq, data.topics);";
      if (!s.includes(target)) throw new Error("target 7 not found");
      return s.replace(target, "const missed: EventFrame[] = [];");
    },
  },
  {
    id: 8,
    name: "FTS5 memory.matters.search returns empty results",
    group: "g2_core_crud_ws.test.ts",
    file: "packages/core/src/memory/matters.ts",
    expectMatch: /Expected: true|memory matters CRUD/,
    mutate: (s) => {
      const target = "async search(q: MatterSearchQuery = {}): Promise<MatterDetail[]> {";
      if (!s.includes(target)) throw new Error("target 8 not found");
      return s.replace(target, `${target}\n    return [];`);
    },
  },
  {
    id: 9,
    name: "Path traversal allowed on GET /api/files/content (returns 200 instead of 400)",
    group: "g3_media_updates_repl.test.ts",
    file: "packages/daemon/src/server.ts",
    expectMatch: /Expected: 400[\s\S]*Received: 200/,
    mutate: (s) => {
      const target = 'app.get("/api/files/content", async (c) => {\n      const gate = requireRoute(c, "GET /api/files/content", { allowQueryToken: true });\n      if (!gate.ok) return gate.res;\n      const rawPath = c.req.query("path");\n      const clean = rawPath ? normalizeRelativePosixPath(rawPath) : null;\n      if (!clean) return c.json({ error: "invalid file path" }, 400);';
      if (!s.includes(target)) throw new Error("target 9 not found");
      return s.replace(target, target.replace('return c.json({ error: "invalid file path" }, 400);', 'return c.text("leaked", 200);'));
    },
  },
  {
    id: 10,
    name: "Clips video endpoint ignores Range header (returns 200 instead of 206)",
    group: "g3_media_updates_repl.test.ts",
    file: "packages/daemon/src/server.ts",
    expectMatch: /Expected: 206[\s\S]*Received: 200/,
    mutate: (s) => {
      const target = 'app.get("/clips/:id/video", (c) => {';
      if (!s.includes(target)) throw new Error("target 10 not found");
      return s.replace(target, `${target}\n      if (c.req.header("range")) return c.body(new Uint8Array(64), 200);`);
    },
  },
];

const scratch = mkdtempSync(join(process.env.TMPDIR || "/private/tmp", "helm-fault-proof-"));
const homeDir = join(scratch, "home");
const dataDir = join(scratch, "data");
mkdirSync(homeDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });

// Build a clean copy of packages/ + tests/wire-contract/ + symlinks to apps, node_modules & package.json
const copyRoot = join(scratch, "repo");
mkdirSync(copyRoot, { recursive: true });
cpSync(join(REPO_ROOT, "packages/daemon"), join(copyRoot, "packages/daemon"), { recursive: true });
cpSync(join(REPO_ROOT, "packages/core"), join(copyRoot, "packages/core"), { recursive: true });
cpSync(join(REPO_ROOT, "packages/protocol"), join(copyRoot, "packages/protocol"), { recursive: true });
cpSync(join(REPO_ROOT, "packages/hub"), join(copyRoot, "packages/hub"), { recursive: true });
cpSync(join(REPO_ROOT, "tests/wire-contract"), join(copyRoot, "tests/wire-contract"), { recursive: true });
cpSync(join(REPO_ROOT, "package.json"), join(copyRoot, "package.json"));
cpSync(join(REPO_ROOT, "tsconfig.base.json"), join(copyRoot, "tsconfig.base.json"));
symlinkSync(join(REPO_ROOT, "node_modules"), join(copyRoot, "node_modules"));
symlinkSync(join(REPO_ROOT, "apps"), join(copyRoot, "apps"));

let caught = 0;
const tStart = performance.now();

try {
  for (const fault of FAULTS) {
    const absFile = join(copyRoot, fault.file);
    const original = readFileSync(absFile, "utf8");
    const mutated = fault.mutate(original);
    writeFileSync(absFile, mutated, "utf8");

    const t0 = performance.now();
    try {
      const cliPath = join(copyRoot, "packages/daemon/src/cli.ts");
      const testPath = fault.checkCompletenessOnly
        ? join(copyRoot, "tests/wire-contract", fault.group)
        : join(REPO_ROOT, "tests/wire-contract", fault.group);
      const proc = Bun.spawn([process.execPath, "test", testPath], {
        cwd: fault.checkCompletenessOnly ? copyRoot : REPO_ROOT,
        env: {
          ...process.env,
          HOME: homeDir,
          HELM_DATA_DIR: dataDir,
          HELM_TAILSCALE: "0",
          TMPDIR: process.env.TMPDIR || "/private/tmp",
          HELMD_CMD: JSON.stringify([process.execPath, cliPath, "daemon"]),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      const combined = `${out}\n${err}`;
      const crashedEarly = combined.includes("helmd exited early");
      const matched = !crashedEarly && code !== 0 && fault.expectMatch.test(combined);
      const firstErr =
        combined
          .split("\n")
          .find((l) => l.includes("error:") || l.includes("Expected:") || l.includes("(fail)"))
          ?.trim() ?? `exit=${code}`;
      const ms = Math.round(performance.now() - t0);
      if (matched) {
        caught++;
        console.log(`[CAUGHT ${fault.id}/10] (${ms} ms) ${fault.name} -> ${firstErr}`);
      } else {
        console.error(`[MISSED ${fault.id}/10] (${ms} ms) ${fault.name} (code=${code}, crashed=${crashedEarly}) -> ${firstErr}`);
      }
    } finally {
      writeFileSync(absFile, original, "utf8");
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

const totalMs = Math.round(performance.now() - tStart);
console.log(`\nFault proof summary: ${caught}/${FAULTS.length} faults caught in ${totalMs} ms`);
process.exit(caught === FAULTS.length ? 0 : 1);
