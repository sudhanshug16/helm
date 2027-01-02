#!/usr/bin/env bun
/**
 * Round 2 / Part 1 adversarial front-door hardening suite for pure-Blood `packages/helmd-blood`.
 *
 * Tests (all over real TCP/HTTP/WS against `helmd-blood` on a free port with throwaway data):
 *  1. Two Content-Length headers (conflicting & duplicate) -> 400
 *  2. Content-Length + Transfer-Encoding: chunked -> 400
 *  3. obs-fold header continuation -> 400
 *  4. 64 KiB request head -> 431
 *  5. Head sent byte-by-byte -> 200
 *  6. Pipelined HTTP/1.1 requests (Blood + TS upstream mix on one socket) -> 3 ordered 200s
 *  7. Chunked upload (Transfer-Encoding: chunked) -> 200/201 with exact dechunked payload
 *  8. 300 simultaneously open /ws connections with constant low OS thread count (zero thread-per-WS!)
 *  9. Slow client stalled mid-head -> 408 without blocking other clients
 * 10. Method name hidden inside a string in another field of RPC body -> routed by real top-level method
 * 11. Duplicate `method` keys (both orders + \u006dethod escape + duplicate `id`) -> 400 before dispatch
 * 12. Trap survival on pure-Blood supervisor (`_test.trap` -> exit 101 -> 500 + worker respawn in ms, /ws alive)
 */

import { existsSync, readFileSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { resolve } from "node:path";
import { startHelmd } from "./harness";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

/** Sends raw bytes on a fresh TCP socket and collects the response (until EOF or first HTTP response). */
async function rawTcpExchange(port: number, payload: string | Uint8Array, opts?: { waitMs?: number }): Promise<string> {
  return await new Promise<string>((res, rej) => {
    const chunks: Buffer[] = [];
    const sock = netConnect({ host: "127.0.0.1", port }, () => {
      sock.write(payload);
    });
    const timer = setTimeout(() => {
      sock.destroy();
      res(Buffer.concat(chunks).toString("utf8"));
    }, opts?.waitMs ?? 2000);
    sock.on("data", (d) => chunks.push(d));
    sock.on("end", () => {
      clearTimeout(timer);
      res(Buffer.concat(chunks).toString("utf8"));
    });
    sock.on("close", () => {
      clearTimeout(timer);
      res(Buffer.concat(chunks).toString("utf8"));
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      if (chunks.length > 0) {
        res(Buffer.concat(chunks).toString("utf8"));
      } else {
        rej(err);
      }
    });
  });
}

function parseStatus(rawResp: string): number {
  const m = rawResp.match(/^HTTP\/1\.[01]\s+(\d{3})\b/);
  return m ? Number(m[1]) : 0;
}

function countOsThreads(pid: number): number {
  if (process.platform === "linux" && existsSync(`/proc/${pid}/status`)) {
    const st = readFileSync(`/proc/${pid}/status`, "utf8");
    const m = st.match(/^Threads:\s+(\d+)/m);
    return m ? Number(m[1]) : -1;
  }
  // macOS: `ps -M -p <pid>` prints header + 1 line per Mach thread
  const out = Bun.spawnSync(["ps", "-M", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  const lines = new TextDecoder().decode(out.stdout).trim().split("\n");
  return Math.max(0, lines.length - 1);
}

async function main(): Promise<void> {
  const repoRoot = resolve(import.meta.dir, "..", "..");
  const bloodBin = process.env.HELMD_BLOOD_BIN || resolve(repoRoot, "packages/helmd-blood/target/helmd-blood");
  const bunBin = process.env.HELM_BLOOD_BUN || process.execPath;
  const upstreamCli = resolve(repoRoot, "packages/daemon/src/cli.ts");

  const helmd = await startHelmd({
    cmdOverride: [bloodBin, "--bun", bunBin, "--upstream-cli", upstreamCli],
    extraEnv: {
      HELM_BLOOD_ALLOW_FAULT_INJECT: "1",
      HELM_BLOOD_BUN: bunBin,
      HELM_BLOOD_READ_PROGRESS_MS: "500",
      HELM_BLOOD_IDLE_MS: "5000",
    },
  });

  try {
    const port = helmd.port;
    const auth = `Bearer ${helmd.ownerToken}`;
    console.log(`[start] Pure-Blood helmd-blood PID ${helmd.pid} on 127.0.0.1:${port}`);

    // 1. Two Content-Length headers (conflicting AND duplicate) -> 400
    {
      const r1 = await rawTcpExchange(
        port,
        `POST /api/rpc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: ${auth}\r\nContent-Length: 2\r\nContent-Length: 4\r\nConnection: close\r\n\r\n{}`,
      );
      assert(parseStatus(r1) === 400, `conflicting Content-Length must be 400, got: ${r1.slice(0, 120)}`);

      const r2 = await rawTcpExchange(
        port,
        `POST /api/rpc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: ${auth}\r\nContent-Length: 2\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      );
      assert(parseStatus(r2) === 400, `duplicate Content-Length must be 400, got: ${r2.slice(0, 120)}`);
      console.log("[1/12] PASS: Two Content-Length headers (conflicting + duplicate) rejected with 400");
    }

    // 2. Content-Length + Transfer-Encoding: chunked -> 400
    {
      const r = await rawTcpExchange(
        port,
        `POST /api/rpc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: ${auth}\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n`,
      );
      assert(parseStatus(r) === 400, `CL+TE smuggling must be 400, got: ${r.slice(0, 120)}`);
      console.log("[2/12] PASS: Content-Length + Transfer-Encoding rejected with 400");
    }

    // 3. obs-fold (continuation header line starting with SP or HTAB) -> 400
    {
      const r1 = await rawTcpExchange(
        port,
        `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Test: foo\r\n bar\r\nConnection: close\r\n\r\n`,
      );
      assert(parseStatus(r1) === 400, `obs-fold (SP) must be 400, got: ${r1.slice(0, 120)}`);

      const r2 = await rawTcpExchange(
        port,
        `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Test: foo\r\n\tbar\r\nConnection: close\r\n\r\n`,
      );
      assert(parseStatus(r2) === 400, `obs-fold (HTAB) must be 400, got: ${r2.slice(0, 120)}`);
      console.log("[3/12] PASS: obs-fold (SP and HTAB) rejected with 400");
    }

    // 4. 64 KiB request head -> 431
    {
      const bigVal = "a".repeat(65_536);
      const r = await rawTcpExchange(
        port,
        `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Huge: ${bigVal}\r\nConnection: close\r\n\r\n`,
      );
      assert(parseStatus(r) === 431, `64 KiB head must be 431, got: ${r.slice(0, 120)}`);
      console.log("[4/12] PASS: 64 KiB request head rejected with 431");
    }

    // 5. Request head sent byte by byte -> 200
    {
      const reqStr = `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`;
      const raw = await new Promise<string>((res, rej) => {
        const chunks: Buffer[] = [];
        const sock = netConnect({ host: "127.0.0.1", port }, async () => {
          for (let i = 0; i < reqStr.length; i++) {
            sock.write(reqStr[i]!);
            await Bun.sleep(1);
          }
        });
        sock.on("data", (d) => chunks.push(d));
        sock.on("end", () => res(Buffer.concat(chunks).toString("utf8")));
        sock.on("error", rej);
      });
      assert(parseStatus(raw) === 200 && raw.includes('"service":"helmd"'), `byte-by-byte failed: ${raw.slice(0, 160)}`);
      console.log("[5/12] PASS: Request head sent byte-by-byte returned 200");
    }

    // 6. Pipelined HTTP/1.1 requests on a single TCP connection (Blood + Blood + TS upstream)
    {
      const body1 = JSON.stringify({ id: "pipe1", method: "quietTime.get", params: {} });
      const body2 = JSON.stringify({ id: "pipe2", method: "projects.list", params: {} });
      const pipeline =
        `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n` +
        `POST /api/rpc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: ${auth}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body1)}\r\n\r\n${body1}` +
        `POST /api/rpc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: ${auth}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body2)}\r\nConnection: close\r\n\r\n${body2}`;
      const raw = await rawTcpExchange(port, pipeline, { waitMs: 3000 });
      const statuses = [...raw.matchAll(/HTTP\/1\.1\s+(\d{3})\b/g)].map((m) => Number(m[1]));
      assert(statuses.length === 3 && statuses.every((s) => s === 200), `expected 3 pipelined 200s, got ${JSON.stringify(statuses)}: ${raw}`);
      const idxHealth = raw.indexOf('"service":"helmd"');
      const idxPipe1 = raw.indexOf('"id":"pipe1"');
      const idxPipe2 = raw.indexOf('"id":"pipe2"');
      assert(idxHealth >= 0 && idxPipe1 > idxHealth && idxPipe2 > idxPipe1, "pipelined responses out of order");
      console.log("[6/12] PASS: 3 pipelined HTTP/1.1 requests (Blood + Blood + TS) answered in order on 1 socket");
    }

    // 7. Chunked upload (Transfer-Encoding: chunked) -> both Blood RPC and TS pass-through file PUT
    {
      const rpcJson = JSON.stringify({ id: "chk1", method: "quietTime.get", params: {} });
      const half = Math.floor(rpcJson.length / 2);
      const p1 = rpcJson.slice(0, half);
      const p2 = rpcJson.slice(half);
      const chunkedRpc =
        `POST /api/rpc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: ${auth}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n` +
        `${Buffer.byteLength(p1).toString(16)}\r\n${p1}\r\n` +
        `${Buffer.byteLength(p2).toString(16)}\r\n${p2}\r\n` +
        `0\r\n\r\n`;
      const r1 = await rawTcpExchange(port, chunkedRpc);
      assert(parseStatus(r1) === 200 && r1.includes('"id":"chk1"'), `chunked Blood RPC failed: ${r1.slice(0, 200)}`);

      const fileBody = "chunked-upload-payload-0123456789-abcdef";
      const chunkedPut =
        `PUT /api/files/content?path=chunked_test.txt HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: ${auth}\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n` +
        `10\r\n${fileBody.slice(0, 16)}\r\n` +
        `${(fileBody.length - 16).toString(16)}\r\n${fileBody.slice(16)}\r\n` +
        `0\r\n\r\n`;
      const r2 = await rawTcpExchange(port, chunkedPut);
      assert(parseStatus(r2) === 200 || parseStatus(r2) === 201, `chunked TS file PUT failed: ${r2.slice(0, 200)}`);
      const readBack = await helmd.http("GET", "/api/files/content?path=chunked_test.txt");
      assert(readBack.status === 200 && (await readBack.text()) === fileBody, "chunked file read-back mismatch");
      console.log("[7/12] PASS: Chunked uploads (Blood RPC + TS pass-through PUT) dechunked cleanly");
    }

    // 8. 300 simultaneously open /ws connections with constant low OS thread count!
    {
      const threadsBefore = countOsThreads(helmd.pid);
      const sockets: WebSocket[] = [];
      const helloPromises: Promise<void>[] = [];
      const N = 300;

      // Open in batches of 50 to avoid ephemeral port / accept queue burst spikes
      for (let batch = 0; batch < N; batch += 50) {
        const batchPromises: Promise<void>[] = [];
        for (let i = 0; i < 50; i++) {
          const ws = new WebSocket(`${helmd.wsUrl}/ws?token=${encodeURIComponent(helmd.ownerToken)}`);
          sockets.push(ws);
          const p = new Promise<void>((res, rej) => {
            const t = setTimeout(() => rej(new Error(`WS #${batch + i} hello timeout`)), 8000);
            ws.addEventListener("message", (ev) => {
              try {
                const f = JSON.parse(String(ev.data)) as { kind?: string };
                if (f.kind === "hello") {
                  clearTimeout(t);
                  res();
                }
              } catch {
                // ignore
              }
            });
            ws.addEventListener("error", () => {
              clearTimeout(t);
              rej(new Error(`WS #${batch + i} error`));
            });
          });
          batchPromises.push(p);
          helloPromises.push(p);
        }
        await Promise.all(batchPromises);
      }

      const threadsAt300 = countOsThreads(helmd.pid);
      assert(threadsAt300 > 0 && threadsAt300 <= 12, `Expected constant low thread count with 300 open /ws, got ${threadsAt300} threads!`);

      // Verify HTTP still works cleanly while 300 /ws connections are open
      const hRes = await helmd.http("GET", "/health", { caller: "none" });
      assert(hRes.status === 200, "HTTP /health failed while 300 /ws open");

      // Subscribe socket #0 and #299 and verify live event arrives on both
      sockets[0]!.send(JSON.stringify({ kind: "subscribe", topics: [] }));
      sockets[299]!.send(JSON.stringify({ kind: "subscribe", topics: [] }));
      await Bun.sleep(50);

      const waitTask = (ws: WebSocket, title: string) =>
        new Promise<void>((res, rej) => {
          const t = setTimeout(() => rej(new Error("live event timeout at 300 WS")), 5000);
          ws.addEventListener("message", (ev) => {
            if (String(ev.data).includes(title)) {
              clearTimeout(t);
              res();
            }
          });
        });

      const title = "Event_Across_300_WS";
      const p0 = waitTask(sockets[0]!, title);
      const p299 = waitTask(sockets[299]!, title);
      await helmd.rpc("tasks.create", { title });
      await Promise.all([p0, p299]);

      for (const ws of sockets) ws.close();
      await Bun.sleep(100);
      console.log(`[8/12] PASS: 300 simultaneously open /ws connections served cleanly (supervisor OS threads: before=${threadsBefore}, at_300_ws=${threadsAt300})`);
    }

    // 9. Slow client stalled mid-head -> 408 without blocking other clients!
    {
      let slowResp = "";
      const slowDone = new Promise<void>((res) => {
        const sock = netConnect({ host: "127.0.0.1", port }, () => {
          sock.write("GET /health HTTP/1.1\r\nHost: 127.0.0.1"); // intentionally incomplete!
        });
        const chunks: Buffer[] = [];
        sock.on("data", (d) => chunks.push(d));
        sock.on("end", () => {
          slowResp = Buffer.concat(chunks).toString("utf8");
          res();
        });
        sock.on("close", () => {
          slowResp = Buffer.concat(chunks).toString("utf8");
          res();
        });
      });

      // Immediately issue a normal request while the slow client is stalled: must complete fast (< 200 ms)
      const t0 = performance.now();
      const fast = await helmd.http("GET", "/health", { caller: "none" });
      const fastMs = performance.now() - t0;
      assert(fast.status === 200 && fastMs < 200, `slow client blocked healthy client (${fastMs.toFixed(1)} ms)`);

      await Promise.race([slowDone, Bun.sleep(2500)]);
      assert(parseStatus(slowResp) === 408, `slow client must receive 408, got: ${slowResp.slice(0, 120)}`);
      console.log(`[9/12] PASS: Slow client timed out with 408 while concurrent client served in ${fastMs.toFixed(2)} ms`);
    }

    // 10. Method name hidden inside a string in another field of the RPC body
    {
      const sneakyBody = JSON.stringify({
        id: "sneak1",
        params: {
          name: '{"method":"quietTime.get"}',
          description: '"method":"system.health" and "method":"_test.trap"',
        },
        method: "projects.create",
      });
      const r1 = await fetch(`${helmd.baseUrl}/api/rpc`, {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: sneakyBody,
      });
      assert(r1.status === 200, `sneaky projects.create status=${r1.status}`);
      const j1 = (await r1.json()) as { ok: boolean; result?: { project?: { name: string } } };
      assert(j1.ok === true && j1.result?.project?.name === '{"method":"quietTime.get"}',
        `front door misrouted hidden method string: ${JSON.stringify(j1)}`);

      // Reverse: Blood method with TS method string hidden inside params
      const sneakyBlood = JSON.stringify({
        id: "sneak2",
        params: { ignored: '{"method":"projects.list"}' },
        method: "quietTime.get",
      });
      const r2 = await fetch(`${helmd.baseUrl}/api/rpc`, {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: sneakyBlood,
      });
      assert(r2.status === 200, `sneaky quietTime.get status=${r2.status}`);
      const j2 = (await r2.json()) as { ok: boolean; result?: { config?: { timezone: string } } };
      assert(j2.ok === true && typeof j2.result?.config?.timezone === "string",
        `front door misrouted Blood RPC with hidden method string: ${JSON.stringify(j2)}`);
      console.log("[10/12] PASS: Method names hidden inside string values routed strictly by top-level method");
    }

    // 11. Duplicate `method` keys (both orderings + Unicode escape \u006dethod + duplicate `id`) -> 400!
    {
      const dupBodies = [
        '{"id":"d1","method":"quietTime.get","method":"projects.list","params":{}}',
        '{"id":"d2","method":"projects.list","method":"quietTime.get","params":{}}',
        '{"id":"d3","method":"quietTime.get","\\u006dethod":"projects.list","params":{}}',
        '{"id":"d4","id":"d5","method":"quietTime.get","params":{}}',
      ];
      for (const b of dupBodies) {
        const r = await fetch(`${helmd.baseUrl}/api/rpc`, {
          method: "POST",
          headers: { authorization: auth, "content-type": "application/json" },
          body: b,
        });
        assert(r.status === 400, `duplicate key payload must be 400 (${b}), got ${r.status}`);
        const text = await r.text();
        assert(text.includes("duplicate key"), `expected duplicate key error for ${b}, got ${text}`);
      }
      console.log("[11/12] PASS: Duplicate method/id keys (incl. \\u006dethod escape) rejected with 400 before dispatch");
    }

    // 12. Trap survival on pure-Blood supervisor (`_test.trap` -> exit 101 -> 500 + worker respawn, /ws alive!)
    {
      const supPid = helmd.pid;
      const ws = await helmd.connectWs("/ws");
      await ws.nextFrame((f) => f.kind === "hello", 3000);
      ws.send({ kind: "subscribe", topics: [] });
      let wsClosed = false;
      ws.ws.addEventListener("close", () => { wsClosed = true; });

      const restartMs: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        const r = await fetch(`${helmd.baseUrl}/api/rpc`, {
          method: "POST",
          headers: { authorization: auth, "content-type": "application/json" },
          body: JSON.stringify({ id: `tr_${i}`, method: "_test.trap", params: {} }),
        });
        const dt = performance.now() - t0;
        assert(r.status === 500, `trap #${i + 1}: expected 500, got ${r.status}`);
        assert(r.headers.get("x-helm-worker-recovered") === "1", `trap #${i + 1}: missing x-helm-worker-recovered header`);
        const us = Number(r.headers.get("x-helm-worker-restart-us") ?? "0");
        assert(us > 0, `trap #${i + 1}: missing restart-us header`);
        restartMs.push(us / 1000);
        // Immediate next request succeeds on fresh worker
        const ok = await helmd.rpc<{ config: { timezone: string } }>("quietTime.get");
        assert(ok.config.timezone === "UTC", `post-trap quietTime.get failed (${dt.toFixed(1)} ms)`);
      }

      assert(helmd.pid === supPid && !wsClosed, "supervisor PID changed or open /ws closed during trap!");
      const created = await helmd.rpc<{ task: { id: string } }>("tasks.create", { title: "PureBlood_PostTrap" });
      const ev = await ws.nextFrame(
        (m) => m.kind === "event" && (m.event as { task?: { id?: string } })?.task?.id === created.task.id,
        3000,
      );
      assert(Boolean(ev), "open /ws missed post-trap live event");
      await ws.close();
      restartMs.sort((a, b) => a - b);
      console.log(
        `[12/12] PASS: Trap survival on pure-Blood supervisor (5/5 traps survived, open /ws alive, worker respawn p50=${restartMs[2]!.toFixed(2)} ms, max=${restartMs[4]!.toFixed(2)} ms)`,
      );
    }

    console.log("\nALL 12 PURE-BLOOD FRONT-DOOR HARDENING TESTS PASSED.");
  } finally {
    await helmd.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
