import { afterAll, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leaseCore } from "../../../convex/convex/repoLeases";
import { ME, runs } from "../../../convex/convex/repoLeases.testkit";
import { pollUntil } from "../test-helpers/pollUntil";
import type { LeasePost } from "./repoLease";
import { runUnderLease } from "./repoLeaseCommand";

// `cast repo lease --token-file`: a call that dies while it waits leaves its place to the next one. The deaths are
// real: the CLI runs as a child process against a stub of the server's line, and is killed.

const cleanups: Array<() => void> = [];
// Once, at the end: the CLI tests run side by side, and one ending must not clear the others away.
afterAll(() => { for (const f of cleanups.splice(0).reverse()) f(); });

/** The server's line (convex repoLeases.ts leaseCore) without its clock: places in the order asked, kept until dropped. */
function leaseLine() {
  let holder: string | null = "someone-else";
  const line: string[] = [];
  const asked: Array<[string, string]> = [];
  const answer = (body: Record<string, unknown>): Record<string, unknown> => {
    const [op, token] = [String(body.op), String(body.token)];
    asked.push([op, token]);
    const at = line.indexOf(token);
    if (op === "release") {
      if (at >= 0) line.splice(at, 1);
      if (holder !== token) return { released: false };
      holder = null;
      return { released: true };
    }
    if (op === "park") {
      if (holder !== token) return { parked: false };
      holder = null;
      line.unshift(token);
      return { parked: true, until: Date.now() + 3_600_000 };
    }
    if (holder === token) return { held: true, expires_at: 0 };
    if (op === "renew") return { held: false, holder: "nobody", since: 0, expires_at: 0 };
    if (at < 0) line.push(token);
    if (holder === null && line[0] === token) { line.shift(); holder = token; return { held: true, expires_at: 0 }; }
    return { held: false, holder: "the merge of PR #9 on host-2", since: 0, expires_at: 0, position: line.indexOf(token) + 2, ...(at < 0 ? { joined: true } : {}) };
  };
  return { line, asked, answer, post: (async (_p, body) => answer(body)) as LeasePost, free: () => { holder = null; }, takes: () => asked.filter(([op]) => op === "take").map(([, t]) => t) };
}

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "lease-place-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, "lease-token"), lock: join(dir, "lease-token.lock"), ran: join(dir, "ran") };
}

/** The real CLI against the stub: `cast repo lease --token-file <file> -- sh -c <script>`. `line` answers its asks. */
function cli<L extends { answer: (body: Record<string, unknown>) => unknown }>(line: L, more: string[] = []) {
  const s = scratch();
  const server = Bun.serve({ port: 0, fetch: async (req) => new URL(req.url).pathname === "/cli/repo-lease" ? Response.json(await line.answer(await req.json() as Record<string, unknown>)) : Response.json({}) });
  cleanups.push(() => server.stop(true));
  mkdirSync(join(s.dir, ".codecast"));
  writeFileSync(join(s.dir, ".codecast", "config.json"), JSON.stringify({ auth_token: "tok", convex_url: `http://127.0.0.1:${server.port}` }));
  const start = (script = `echo ran >> ${s.ran}`) => {
    const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../main.ts"), "repo", "lease", "--repo", "o/r", "--token-file", s.file, "--wait", "10m", ...more, "--", "sh", "-c", script],
      { cwd: s.dir, env: { PATH: process.env.PATH!, HOME: s.dir, NODE_ENV: "test", CODECAST_NO_AUTOSTART: "1" }, stdout: "ignore", stderr: "pipe" });
    cleanups.push(() => child.kill("SIGKILL"));
    let said = "";
    void (async () => { const text = new TextDecoder(); for await (const chunk of child.stderr) said += text.decode(chunk, { stream: true }); })();
    return { child, said: () => said };
  };
  return { ...s, line, start };
}
const SLOW = { ms: 20_000, every: 20 };

describe("a call killed while it waits, through the real CLI", () => {
  for (const signal of ["SIGKILL", "SIGTERM", "SIGINT"] as const) {
    test.concurrent(`${signal}: the next call given the file takes the same place, ahead of one that joined since`, async () => {
      const c = cli(leaseLine());
      const first = c.start();
      await pollUntil(() => c.line.line.length === 1, "the first call in line", SLOW);
      const token = c.line.line[0];
      expect(readFileSync(c.file, "utf-8")).toBe(token);
      c.line.answer({ op: "take", token: "joined-later" });
      first.child.kill(signal);
      await first.child.exited;
      expect(readFileSync(c.file, "utf-8")).toBe(token);
      expect(c.line.line).toEqual([token, "joined-later"]);

      c.line.free();
      const next = c.start();
      expect(await next.child.exited).toBe(0);
      expect(readFileSync(c.ran, "utf-8")).toBe("ran\n");
      expect(c.line.line).toEqual(["joined-later"]);
      expect(new Set(c.line.takes())).toEqual(new Set([token, "joined-later"]));
      // The place is used: nothing is left for a later call to ask with.
      expect([existsSync(c.file), existsSync(c.lock)]).toEqual([false, false]);
    }, 60_000);
  }

  // ct-116632: the server's own line (leaseCore) behind the stub, on a clock the test moves, so the place kept is the one
  // the server really keeps.
  for (const [status, outcome] of [["running", "takes the same place, ahead of one that joined since"], ["failed", "joins at the back, since its run has ended"]] as const) {
    test.concurrent(`SIGKILL, then 40 minutes away with the run ${status}: the next call ${outcome}`, async () => {
      const w = runs(3);
      for (const run of w.tables.workflow_runs) run.status = "running";
      let ahead = 0;
      const now = () => Date.now() + ahead;
      const asks: Array<{ token: string; position?: number; joined?: true; held?: boolean }> = [];
      const answer = async (body: Record<string, any>) => {
        const r = await leaseCore(w.ctx, ME as any, { ...body, repository: "codecast-sh/codecast" } as any, now()) as any;
        if (body.op === "take") asks.push({ token: body.token, position: r.position, joined: r.joined, held: r.held });
        return r;
      };
      const waiters = () => (w.tables.repo_leases[0]?.waiters ?? []).map((x: any) => x.token);
      await w.take(0, now());
      const c = cli({ answer }, ["--run", w.ids[1]]);
      const first = c.start();
      await pollUntil(() => waiters().length === 1, "the first call in line", SLOW);
      const token = waiters()[0];
      const since = w.tables.repo_leases[0].waiters[0].since;
      first.child.kill("SIGKILL");
      await first.child.exited;
      await w.take(2, now());
      w.tables.workflow_runs[1].status = status;
      // The holder renews and the later joiner keeps asking, each write dropping whoever the line no longer keeps.
      for (let i = 0; i < 8; i++) {
        ahead += 5 * 60_000;
        await w.take(0, now());
        await w.take(2, now());
      }
      const before = asks.length;
      const next = c.start();
      await pollUntil(() => asks.length > before, "the second call's first ask", SLOW);
      expect(asks[before].token).toBe(token);
      expect(readFileSync(c.file, "utf-8")).toBe(token);
      if (status === "failed") {
        expect(asks[before]).toMatchObject({ position: 3, joined: true });
        expect(waiters()).toEqual(["t2", token]);
        return;
      }
      expect(asks[before]).toMatchObject({ position: 2, joined: undefined });
      expect(waiters()).toEqual([token, "t2"]);
      expect(w.tables.repo_leases[0].waiters[0].since).toBe(since);
      await leaseCore(w.ctx, ME as any, { repository: "codecast-sh/codecast", op: "release", token: "t0", run_id: w.ids[0] }, now());
      expect(await w.take(2, now())).toMatchObject({ held: false, position: 2 });
      expect(await next.child.exited).toBe(0);
      expect(readFileSync(c.ran, "utf-8")).toBe("ran\n");
      expect(await w.take(2, now())).toMatchObject({ held: true });
    }, 60_000);
  }

  test.concurrent("a second live call asks for nothing while the first waits, and goes on in its place once it is killed", async () => {
    const c = cli(leaseLine());
    const first = c.start();
    await pollUntil(() => c.line.line.length === 1, "the first call in line", SLOW);
    const second = c.start();
    await pollUntil(() => second.said().includes(`(pid ${first.child.pid}) is waiting in the place`), "the second call waiting on the first", SLOW);
    expect(c.line.line).toHaveLength(1);
    c.line.free();
    first.child.kill("SIGKILL");
    await first.child.exited;
    expect(await second.child.exited).toBe(0);
    expect(new Set(c.line.takes()).size).toBe(1);
    expect(readFileSync(c.ran, "utf-8")).toBe("ran\n");
  }, 60_000);

  test.concurrent("a call killed while its command runs leaves no token, so the next one cannot run beside that command", async () => {
    const c = cli(leaseLine());
    c.line.free();
    const first = c.start(`echo $$ > ${c.ran}; exec sleep 60`);
    await pollUntil(() => existsSync(c.ran) && readFileSync(c.ran, "utf-8").trim() !== "", "the command running", SLOW);
    cleanups.push(() => { try { process.kill(Number(readFileSync(c.ran, "utf-8")), "SIGKILL"); } catch { /* gone */ } });
    expect(existsSync(c.file)).toBe(false);
    first.child.kill("SIGKILL");
    await first.child.exited;
    const token = c.line.takes()[0];
    c.start();
    await pollUntil(() => c.line.line.length === 1, "the next call in line", SLOW);
    expect(c.line.line[0]).not.toBe(token);
  }, 60_000);
});

describe("the token file", () => {
  const call = (o: Partial<Parameters<typeof runUnderLease>[0]> & { tokenFile: string; post: LeasePost }) => runUnderLease({ repository: "o/r", holder: "x", log: () => {}, signals: new EventEmitter(), pollMs: 5, cmd: ["sh", "-c", "exit 0"], ...o });

  test("a second call is refused, running nothing, when the first gets its turn", async () => {
    const s = scratch();
    const line = leaseLine();
    const said: string[] = [];
    const first = call({ post: line.post, tokenFile: s.file, cmd: ["sh", "-c", `echo ran >> ${s.ran}; sleep 1`] });
    await pollUntil(() => line.line.length === 1, "the first call in line");
    const second = call({ post: line.post, tokenFile: s.file, log: (l) => said.push(l), cmd: ["sh", "-c", `echo ran >> ${s.ran}`] }).then(() => null, (e: Error) => e);
    await pollUntil(() => said.length > 0, "the second call waiting");
    line.free();
    expect((await second)?.message).toContain("got its turn, so this one runs nothing");
    expect(await first).toBe(0);
    expect(readFileSync(s.ran, "utf-8")).toBe("ran\n");
    expect(new Set(line.takes()).size).toBe(1);
  }, 30_000);

  test("a second call's --wait bounds its wait for the first, whose place and file stay as they are", async () => {
    const s = scratch();
    const line = leaseLine();
    const signals = new EventEmitter();
    const first = call({ post: line.post, tokenFile: s.file, signals });
    await pollUntil(() => line.line.length === 1, "the first call in line");
    const err = await call({ post: line.post, tokenFile: s.file, waitMs: 30 }).then(() => null, (e: Error) => e);
    expect(err?.message).toStartWith("still waiting for the lease after 0m: another `cast repo lease` (pid ");
    expect(readFileSync(s.file, "utf-8")).toBe(line.line[0]);
    signals.emit("SIGTERM");
    expect(await first).toBe(143);
  });

  test("a token the server dropped joins at the back, says so once, and the file keeps that new place", async () => {
    const s = scratch();
    const line = leaseLine();
    line.line.push("others");
    writeFileSync(s.file, "dropped");
    const said: string[] = [];
    const err = await call({ post: line.post, tokenFile: s.file, waitMs: 40, log: (l) => said.push(l) }).then(() => null, (e: Error) => e);
    expect(err?.message).toStartWith("still waiting for the lease");
    expect(said.filter((l) => l.includes("joined at the back"))).toEqual(["the server no longer had this place in line on o/r (without an ask it keeps one for fifteen minutes, or four hours while its --run is live), so it joined at the back"]);
    expect(line.line).toEqual(["others", "dropped"]);
    expect(readFileSync(s.file, "utf-8")).toBe("dropped");
    // A place still kept, and a first ask, say nothing of the kind.
    said.length = 0;
    await call({ post: line.post, tokenFile: s.file, waitMs: 20, log: (l) => said.push(l) }).catch(() => {});
    await call({ post: line.post, tokenFile: join(s.dir, "new"), waitMs: 20, log: (l) => said.push(l) }).catch(() => {});
    expect(said.filter((l) => l.includes("joined at the back"))).toEqual([]);
  });

  test("a stop that comes as the lease is granted runs nothing, passes the turn on and keeps the place", async () => {
    const s = scratch();
    const line = leaseLine();
    line.free();
    const signals = new EventEmitter();
    const post: LeasePost = async (p, body) => { const r = await line.post(p, body); if (body.op === "take") signals.emit("SIGTERM"); return r; };
    const said: string[] = [];
    expect(await call({ post, tokenFile: s.file, signals, log: (l) => said.push(l), cmd: ["sh", "-c", `touch ${s.ran}`] })).toBe(143);
    const token = readFileSync(s.file, "utf-8");
    // Parked, so kept for hours: the line gives the server's time, not the keep window of a place still in line.
    expect(said).toEqual([expect.stringMatching(/this place is parked in .* until \d\d:\d\d UTC for the next run$/)]);
    expect(line.asked).toEqual([["take", token], ["park", token]]);
    expect(existsSync(s.ran)).toBe(false);
  });

  test("a stop before the first ask leaves an earlier run's place in line and its token in the file", async () => {
    const s = scratch();
    const line = leaseLine();
    line.line.push("kept", "others");
    writeFileSync(s.file, "kept");
    // Left by a call killed between making its lock and stamping it: the next call waits two seconds before taking it.
    writeFileSync(s.lock, "");
    const signals = new EventEmitter();
    const said: string[] = [];
    const running = call({ post: line.post, tokenFile: s.file, signals, log: (l) => said.push(l) });
    signals.emit("SIGTERM");
    expect(await running).toBe(143);
    expect(line.asked).toEqual([]);
    expect(line.line).toEqual(["kept", "others"]);
    expect(readFileSync(s.file, "utf-8")).toBe("kept");
    expect(said).toEqual([expect.stringContaining("the place is kept in")]);
  }, 30_000);

  test("a killed call's lock whose pid another process now has does not hold the file", async () => {
    const s = scratch();
    const line = leaseLine();
    line.free();
    writeFileSync(s.file, "kept");
    // This test's own pid, stamped long before this process began.
    writeFileSync(s.lock, JSON.stringify({ pid: process.pid, at: 1_000_000 }));
    expect(await call({ post: line.post, tokenFile: s.file })).toBe(0);
    expect(line.takes()).toEqual(["kept"]);
  });

  test("without --token-file a stopped wait gives its place up and writes nothing", async () => {
    const line = leaseLine();
    const signals = new EventEmitter();
    const running = runUnderLease({ post: line.post, repository: "o/r", holder: "x", log: () => {}, signals, pollMs: 5, cmd: ["sh", "-c", "exit 0"] });
    await pollUntil(() => line.line.length === 1, "a wait in line");
    signals.emit("SIGTERM");
    expect(await running).toBe(143);
    expect(line.line).toEqual([]);
  });
});
