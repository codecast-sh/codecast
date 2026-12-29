import { describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseExitCodes, runUnderLease } from "./repoLeaseCommand";
import { apiError, apiPost } from "../castApi";
import type { LeasePost } from "./repoLease";
import { pollUntil } from "../test-helpers/pollUntil";

// `cast repo lease -- <cmd>`: the command runs only once the lease is held, the
// lease goes back when it exits or is stopped, and the exit is the command's.

function server(waits = 0) {
  const ops: string[] = [];
  const notes: unknown[] = [];
  const post = async (_path: string, body: Record<string, unknown>) => {
    ops.push(String(body.op));
    notes.push(body.note);
    if (body.op === "release") return { released: true };
    if (body.op === "take" && waits-- > 0) return { held: false, holder: "the merge of PR #9 on host-2", since: 0, position: 2 };
    return { held: true, expires_at: 0 };
  };
  return { ops, notes, post };
}

describe("cast repo lease", () => {
  test("waits in line, runs the command under the lease, releases after it, and exits with its code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-lease-"));
    try {
      const s = server(1);
      const lines: string[] = [];
      // The command records which asks the server had seen when it ran: it ran held, before the release.
      const code = await runUnderLease({ post: s.post, repository: "o/r", holder: "merge on me", log: (l) => lines.push(l), pollMs: 1, cmd: ["sh", "-c", `echo ran > ${join(dir, "ran")}; exit 3`] });
      expect(code).toBe(3);
      expect(readFileSync(join(dir, "ran"), "utf-8").trim()).toBe("ran");
      expect(s.ops).toEqual(["take", "take", "release"]);
      expect(lines.some((l) => l.startsWith("waiting for the lease on o/r: 2nd in line behind the merge of PR #9 on host-2"))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("--note rides on every take, never on a renewal or the release", async () => {
    const s = server(1);
    expect(await runUnderLease({ post: s.post, repository: "o/r", holder: "x", note: '{"sha":"abc"}', log: () => {}, pollMs: 1, cmd: ["sh", "-c", "exit 0"] })).toBe(0);
    expect(s.ops).toEqual(["take", "take", "release"]);
    expect(s.notes).toEqual(['{"sha":"abc"}', '{"sha":"abc"}', undefined]);
  });

  test("SIGTERM passes to the command and the lease is released; a command that cannot start exits 127, released", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-lease-"));
    const s = server();
    const signals = new EventEmitter();
    const started = join(dir, "started");
    const running = runUnderLease({ post: s.post, repository: "o/r", holder: "x", log: () => {}, signals, cmd: ["sh", "-c", `touch ${started}; exec sleep 30`] });
    await pollUntil(() => { try { readFileSync(started); return true; } catch { return false; } }, "the command started");
    signals.emit("SIGTERM");
    expect(await running).toBe(143);
    expect(s.ops).toEqual(["take", "release"]);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
    rmSync(dir, { recursive: true, force: true });

  });

  test("a command naming no program on PATH is refused before it joins the line", async () => {
    const missing = server(Infinity);
    const said: string[] = [];
    expect(await runUnderLease({ post: missing.post, repository: "o/r", holder: "x", log: (l) => said.push(l), cmd: ["status"] })).toBe(127);
    expect(missing.ops).toEqual([]);
    expect(said[0]).toStartWith("could not start status: no such program on PATH");
  });

  test("--team and --run go to the server as team_id and run_id", async () => {
    const bodies: Record<string, unknown>[] = [];
    const post = async (_p: string, body: Record<string, unknown>) => { bodies.push(body); return body.op === "release" ? { released: true } : { held: true, expires_at: 0 }; };
    expect(await runUnderLease({ post, repository: "o/r", holder: "x", log: () => {}, teamId: "teams_1", runId: "workflow_runs_1", cmd: ["sh", "-c", "exit 0"] })).toBe(0);
    expect(bodies.map((b) => [b.op, b.team_id, b.run_id])).toEqual([["take", "teams_1", "workflow_runs_1"], ["release", "teams_1", "workflow_runs_1"]]);
  });

  test("--wait: a line that outlasts it leaves the line and starts nothing, as a refused lease does", async () => {
    const s = server(Infinity);
    const started = Date.now();
    const err = await runUnderLease({ post: s.post, repository: "o/r", holder: "x", log: () => {}, waitMs: 30, pollMs: 5, cmd: ["sh", "-c", "exit 0"] }).then(() => null, (e: Error) => e);
    expect(err?.message).toStartWith("still waiting for the lease after 0m: 2nd in line behind the merge of PR #9 on host-2");
    expect(Date.now() - started).toBeLessThan(2000);
    // It gave its place up: the last ask leaves the line, and no command ran under a lease.
    expect(s.ops.at(-1)).toBe("release");
    expect(s.ops.filter((o) => o !== "take")).toEqual(["release"]);
  });

  // As the Merge station merges unleased: a workspace refused the repository, or a server with no lease, runs the
  // command without the lease, saying so once; --require keeps the refusal, and so does any other refusal.
  const unleasable = {
    "the server will not lease the repository to the workspace": "Run run_1 cannot lease o/r: neither its workspace nor any of your teams works on it.",
    "the server has no lease route": "this codecast server has no /cli/repo-lease route — it needs a newer deployment.",
  };
  for (const [why, refusal] of Object.entries(unleasable)) {
    test(`${why}: the command runs without the lease, saying so once, and exits with its code; --require refuses`, async () => {
      const refuse = async () => { throw new Error(refusal); };
      const said: string[] = [];
      expect(await runUnderLease({ post: refuse, repository: "o/r", holder: "x", log: (l) => said.push(l), cmd: ["sh", "-c", "exit 5"] })).toBe(5);
      expect(said).toEqual([`running without the repository's turn: ${refusal}`]);
      const strict = await runUnderLease({ post: refuse, repository: "o/r", holder: "x", log: () => {}, require: true, cmd: ["sh", "-c", "exit 0"] }).then(() => null, (e: Error) => e);
      expect(strict?.message).toBe(refusal);
    });
  }

  test("any other refusal of the lease still refuses, starting nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-lease-"));
    try {
      const refuse = async () => { throw new Error("No run run_1 you can lease a repository for."); };
      const err = await runUnderLease({ post: refuse, repository: "o/r", holder: "x", log: () => {}, cmd: ["sh", "-c", `touch ${join(dir, "ran")}`] }).then(() => null, (e: Error) => e);
      expect(err?.message).toBe("No run run_1 you can lease a repository for.");
      expect(() => readFileSync(join(dir, "ran"))).toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a lease lost while the command runs is said loudly; with --strict the command is ended", async () => {
    // The renewal finds another holder: the lease went to the next in line while this one ran.
    const lostServer = () => {
      const ops: string[] = [];
      const post = async (_p: string, body: Record<string, unknown>) => {
        ops.push(String(body.op));
        if (body.op === "renew") return { held: false, holder: "the merge of PR #9 on host-2", since: 0, expires_at: 0 };
        return body.op === "release" ? { released: false } : { held: true, expires_at: 0 };
      };
      return { ops, post };
    };
    const loose = lostServer();
    const said: string[] = [];
    // At 5ms a tick 10ms late counts as a frozen machine, which a busy CI host makes; repoLease.test.ts holds that clause on a fake clock.
    expect(await runUnderLease({ post: loose.post, repository: "o/r", holder: "x", log: (l) => said.push(l), renewMs: 5, cmd: ["sh", "-c", "sleep 0.3; exit 4"] })).toBe(4);
    expect(said.filter((l) => l.includes("was LOST")).map((l) => l.replace(/\d+s ago, at [\d:]+ UTC/, "0s ago").replace(/, and this machine ran none of its renewals for \d+s \(asleep or frozen\)/, ""))).toEqual(["!! the lease on o/r was LOST while `sh -c sleep 0.3; exit 4` runs (the merge of PR #9 on host-2 holds it; the server last answered a renewal 0s ago, and a lease not renewed for ten minutes goes to the next in line): another merge or deploy may now run beside it"]);
    const strict = lostServer();
    const started = Date.now();
    expect(await runUnderLease({ post: strict.post, repository: "o/r", holder: "x", log: () => {}, renewMs: 5, strict: true, cmd: ["sleep", "30"] })).toBe(143);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(strict.ops.at(-1)).toBe("release");
  });

  test("a SIGINT that comes during a take ends the wait at once, never after another poll", async () => {
    const ops: string[] = [];
    let answer: (v: unknown) => void = () => {};
    const post = (_p: string, body: Record<string, unknown>) => {
      ops.push(String(body.op));
      if (body.op === "release") return Promise.resolve({ released: false });
      return new Promise((res) => { answer = res; });
    };
    const signals = new EventEmitter();
    // A poll of a minute: a wait that sat through it would outlast the test.
    const running = runUnderLease({ post, repository: "o/r", holder: "x", log: () => {}, signals, pollMs: 60_000, cmd: ["sh", "-c", "exit 0"] });
    await pollUntil(() => ops.length === 1, "the take in flight");
    signals.emit("SIGINT");
    answer({ held: false, holder: "merge A", since: 0, position: 2 });
    expect(await running).toBe(130);
    expect(ops).toEqual(["take", "release"]);
  }, 5000);

  test("a SIGINT the command got from the terminal is not sent again; without a terminal it is passed on", async () => {
    const shared = server();
    const signals = new EventEmitter();
    const dir = mkdtempSync(join(tmpdir(), "repo-lease-"));
    const started = join(dir, "started");
    // The command finishes on its own (sleep exits 0): our SIGINT never reached it, which would have ended it at 130.
    const own = runUnderLease({ post: shared.post, repository: "o/r", holder: "x", log: () => {}, signals, forwardInt: false, cmd: ["sh", "-c", `touch ${started}; exec sleep 0.5`] });
    await pollUntil(() => { try { readFileSync(started); return true; } catch { return false; } }, "the command started");
    signals.emit("SIGINT");
    expect(await own).toBe(0);
    rmSync(started);
    // A shell started with SIGINT ignored (a test runner's children can be) can neither die of it nor trap it, so the
    // command is a bun script that installs its own handler before it says it started.
    const onInt = `process.on("SIGINT", () => process.exit(130)); require("fs").writeFileSync(${JSON.stringify(started)}, ""); setTimeout(() => {}, 30000);`;
    const passed = runUnderLease({ post: server().post, repository: "o/r", holder: "x", log: () => {}, signals, forwardInt: true, cmd: [process.execPath, "-e", onInt] });
    await pollUntil(() => { try { readFileSync(started); return true; } catch { return false; } }, "the command started");
    signals.emit("SIGINT");
    expect(await passed).toBe(130);
    rmSync(dir, { recursive: true, force: true });
    // Two spawns and two waits, each pollUntil's budget stretching with load past bun's 5 s default.
  }, 30_000);

  test("a command spawn refuses outright is reported as one that could not start, and the lease goes back", async () => {
    const s = server();
    const said: string[] = [];
    // A path skips the PATH check, so the refusal comes from spawn itself, after the lease was taken.
    expect(await runUnderLease({ post: s.post, repository: "o/r", holder: "x", log: (l) => said.push(l), cmd: ["/no/such/dir/no-such-command"] })).toBe(127);
    expect(said.some((l) => l.startsWith("could not start /no/such/dir/no-such-command"))).toBe(true);
    expect(s.ops).toEqual(["take", "release"]);
  });

  test("a signal while waiting in line leaves the line and starts nothing", async () => {
    const s = server(Infinity);
    const signals = new EventEmitter();
    const running = runUnderLease({ post: s.post, repository: "o/r", holder: "x", log: () => {}, signals, pollMs: 5, cmd: ["sh", "-c", "exit 0"] });
    await pollUntil(() => s.ops.length >= 2, "a wait in line");
    signals.emit("SIGINT");
    expect(await running).toBe(130);
    expect(s.ops.at(-1)).toBe("release");
    expect(s.ops.filter((o) => o !== "take")).toEqual(["release"]);
  });

  // Union's Merge station runs `cast repo lease --wait 120m` once a visit: without the file, each visit after a wait
  // ran out rejoined the line at its back.
  test("--token-file: a wait that runs out keeps its place in the file, and the next run asks again in it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-lease-"));
    const file = join(dir, "lease-token");
    try {
      const asked: Array<[string, string]> = [];
      let grant = false;
      const post = async (_p: string, body: Record<string, unknown>) => {
        asked.push([String(body.op), String(body.token)]);
        if (body.op === "release") return { released: true };
        return grant ? { held: true, expires_at: 0 } : { held: false, holder: "the merge of PR #9 on host-2", since: 0, position: 2 };
      };
      const said: string[] = [];
      const err = await runUnderLease({ post, repository: "o/r", holder: "x", log: (l) => said.push(l), waitMs: 30, pollMs: 5, tokenFile: file, cmd: ["sh", "-c", "exit 0"] }).then(() => null, (e: Error) => e);
      expect(err?.message).toStartWith("still waiting for the lease after 0m: 2nd in line behind the merge of PR #9 on host-2");
      // Still in line: nothing released, and every ask carried the token now in the file.
      const token = readFileSync(file, "utf-8");
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.filter(([op, t]) => op !== "take" || t !== token)).toEqual([]);
      expect(said.at(-1)).toBe(`still in line for the lease on o/r: the place is kept in ${file} for the next run, if it asks within fifteen minutes, or four hours while its --run is live`);

      asked.length = 0;
      grant = true;
      expect(await runUnderLease({ post, repository: "o/r", holder: "x", log: () => {}, waitMs: 30, pollMs: 5, tokenFile: file, cmd: ["sh", "-c", "exit 6"] })).toBe(6);
      expect(asked).toEqual([["take", token], ["release", token]]);
      expect(existsSync(file)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("--token-file: a refusal keeps no place; a stop while waiting leaves it in line, its token in the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-lease-"));
    const file = join(dir, "lease-token");
    try {
      writeFileSync(file, "kept-by-the-last-run");
      const tokens: string[] = [];
      const refuse = async (_p: string, body: Record<string, unknown>) => { tokens.push(String(body.token)); throw new Error("No run run_1 you can lease a repository for."); };
      const err = await runUnderLease({ post: refuse, repository: "o/r", holder: "x", log: () => {}, waitMs: 30, pollMs: 5, tokenFile: file, cmd: ["sh", "-c", "exit 0"] }).then(() => null, (e: Error) => e);
      expect(err?.message).toBe("No run run_1 you can lease a repository for.");
      expect(tokens).toEqual(["kept-by-the-last-run"]);
      expect(existsSync(file)).toBe(false);

      const s = server(Infinity);
      const signals = new EventEmitter();
      const running = runUnderLease({ post: s.post, repository: "o/r", holder: "x", log: () => {}, signals, pollMs: 5, tokenFile: file, cmd: ["sh", "-c", "exit 0"] });
      await pollUntil(() => s.ops.length >= 2, "a wait in line");
      signals.emit("SIGINT");
      expect(await running).toBe(130);
      expect(s.ops.filter((op) => op !== "take")).toEqual([]);
      expect(readFileSync(file, "utf-8")).not.toBe("");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // Union's Merge stops the wait of a landing that a batch ahead already landed, and deletes its token first: that place
  // held up the line until the server took it for gone (ct-118691).
  test("--token-file: a stop, or a wait that runs out, once the file was deleted gives the place up, and a turn granted as the stop came goes to the line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-lease-"));
    const file = join(dir, "lease-token");
    try {
      for (const kept of [undefined, "kept-by-the-last-run"]) {
        if (kept) writeFileSync(file, kept);
        const s = server(Infinity);
        const signals = new EventEmitter();
        const said: string[] = [];
        const running = runUnderLease({ post: s.post, repository: "o/r", holder: "x", log: (l) => said.push(l), signals, pollMs: 5, tokenFile: file, cmd: ["sh", "-c", "exit 0"] });
        await pollUntil(() => s.ops.length >= 2, "a wait in line");
        rmSync(file);
        signals.emit("SIGTERM");
        expect(await running).toBe(143);
        expect(s.ops.filter((op) => op !== "take")).toEqual(["release"]);
        expect(said.filter((l) => l.startsWith("still in line"))).toEqual([]);
        expect(existsSync(file)).toBe(false);
      }

      // The wait runs out between the caller deleting the file and its stop: no run is coming back for that place either.
      const s = server(Infinity);
      const said: string[] = [];
      const waited = runUnderLease({ post: s.post, repository: "o/r", holder: "x", log: (l) => said.push(l), waitMs: 300, pollMs: 5, tokenFile: file, cmd: ["sh", "-c", "exit 0"] }).then(() => null, (e: Error) => e);
      await pollUntil(() => s.ops.length >= 1, "a wait in line");
      rmSync(file);
      expect((await waited)?.message).toStartWith("still waiting for the lease after");
      expect(s.ops.filter((op) => op !== "take")).toEqual(["release"]);
      expect(said.filter((l) => l.startsWith("still in line"))).toEqual([]);

      // The stop comes while the server grants the lease: with the file there the place is parked, without it released.
      for (const deleted of [false, true]) {
        const ops: string[] = [];
        const signals = new EventEmitter();
        const post = async (_p: string, body: Record<string, unknown>) => {
          ops.push(String(body.op));
          if (body.op === "park") return { parked: true, until: 0 };
          if (body.op === "release") return { released: true };
          if (deleted) rmSync(file);
          signals.emit("SIGTERM");
          return { held: true, expires_at: 0 };
        };
        expect(await runUnderLease({ post, repository: "o/r", holder: "x", log: () => {}, signals, tokenFile: file, cmd: ["sh", "-c", "exit 0"] })).toBe(143);
        expect(ops).toEqual(["take", deleted ? "release" : "park"]);
        expect(existsSync(file)).toBe(!deleted);
        rmSync(file, { force: true });
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("--park-on: a command that exits with a listed code parks its place in the token file, and the next run asks again in it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-lease-"));
    const file = join(dir, "lease-token");
    try {
      const asked: Array<[string, string]> = [];
      const post = async (_p: string, body: Record<string, unknown>) => {
        asked.push([String(body.op), String(body.token)]);
        if (body.op === "release") return { released: true };
        if (body.op === "park") return { parked: true, until: Date.UTC(2026, 11, 16, 18, 5) };
        return { held: true, expires_at: 0 };
      };
      const said: string[] = [];
      // The turn found a conflict with main (exit 4): the lease goes to the line, and the place it held waits in the file.
      expect(await runUnderLease({ post, repository: "o/r", holder: "x", log: (l) => said.push(l), tokenFile: file, parkOn: [4, 9], cmd: ["sh", "-c", "exit 4"] })).toBe(4);
      const token = readFileSync(file, "utf-8");
      expect(asked).toEqual([["take", token], ["park", token]]);
      expect(said.at(-1)).toBe(`the lease on o/r goes to the next in line, and this place is parked in ${file} until 18:05 UTC for the next run`);

      // The next run asks again in that place; an exit it did not list releases, keeping nothing.
      asked.length = 0;
      expect(await runUnderLease({ post, repository: "o/r", holder: "x", log: () => {}, tokenFile: file, parkOn: [4, 9], cmd: ["sh", "-c", "exit 0"] })).toBe(0);
      expect(asked).toEqual([["take", token], ["release", token]]);
      expect(existsSync(file)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("--park-on: a park the server will not take, or a stopped command, gives the place up and leaves no file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-lease-"));
    const file = join(dir, "lease-token");
    try {
      // A server from before parks refuses the op: the lease is released, as it always was.
      const ops: string[] = [];
      const older = async (_p: string, body: Record<string, unknown>) => {
        ops.push(String(body.op));
        if (body.op === "park") throw apiError("The server did not accept this request", 400);
        return body.op === "release" ? { released: true } : { held: true, expires_at: 0 };
      };
      const said: string[] = [];
      expect(await runUnderLease({ post: older, repository: "o/r", holder: "x", log: (l) => said.push(l), tokenFile: file, parkOn: [4], cmd: ["sh", "-c", "exit 4"] })).toBe(4);
      expect(ops).toEqual(["take", "park", "release"]);
      expect(existsSync(file)).toBe(false);
      expect(said.at(-1)).toBe("could not park the place in line on o/r, so it was given up: the next run joins the line at the back");

      // A token file that cannot be written loses the place, never the command's own exit, which its caller routes on.
      const parks = async (_p: string, body: Record<string, unknown>) => (body.op === "park" ? { parked: true, until: 0 } : body.op === "release" ? { released: true } : { held: true, expires_at: 0 });
      const nowhere = join(dir, "gone", "lease-token");
      said.length = 0;
      expect(await runUnderLease({ post: parks, repository: "o/r", holder: "x", log: (l) => said.push(l), tokenFile: nowhere, parkOn: [4], cmd: ["sh", "-c", "exit 4"] })).toBe(4);
      expect(said.at(-1)).toStartWith(`the place parked on o/r could not be kept in ${nowhere} (`);

      // A command stopped by a signal gives its place up, whatever its exit.
      const s = server();
      const signals = new EventEmitter();
      const started = join(dir, "started");
      const running = runUnderLease({ post: s.post, repository: "o/r", holder: "x", log: () => {}, signals, tokenFile: file, parkOn: [143], cmd: ["sh", "-c", `touch ${started}; exec sleep 30`] });
      await pollUntil(() => existsSync(started), "the command started");
      signals.emit("SIGTERM");
      expect(await running).toBe(143);
      expect(s.ops).toEqual(["take", "release"]);
      expect(existsSync(file)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("--park-on reads a comma-separated list of exit codes, and nothing else", () => {
    expect(parseExitCodes("3,4, 5,9")).toEqual([3, 4, 5, 9]);
    expect(parseExitCodes("4")).toEqual([4]);
    for (const bad of ["", "4,", "x", "0", "256", "4;5", "-1"]) expect([bad, parseExitCodes(bad)]).toEqual([bad, null]);
  });

  // Convex's two write-conflict messages as /cli/repo-lease relays them: lib/cliRoute.ts answers the mutation's throw
  // through lib/cliErrorStatus.ts cliErrorReply, a 500 whose body is {"error": <message>} and nothing else. The second
  // wording went unrecognised, so the command exited 75 at once and Union's Merge station lost its place (Dec 15).
  const RELAYED_CONFLICTS = {
    "a table's document": 'Documents read from or written to the "repo_leases" table changed while this mutation was being run and on every subsequent retry. Another call to this mutation changed the document with ID "jh8jvvhp0vny5ww7zcmxex3avd8m5jh6". See https://docs.convex.dev/error#1',
    "the mutation's data": "Data read or written in this mutation changed while it was being run. Consider reducing the amount of data read by using indexed queries with selective index range expressions (https://docs.convex.dev/database/indexes/).",
  };

  // /cli/repo-lease as the real route answers, reached through the real apiPost: `answer` gives the reply to an ask, or
  // undefined to grant it. Each ask is recorded as its op and token.
  function leaseRoute(answer: (body: Record<string, unknown>) => Response | undefined) {
    const asked: Array<[string, string]> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = await req.json() as Record<string, unknown>;
        asked.push([String(body.op), String(body.token)]);
        if (new URL(req.url).pathname !== "/cli/repo-lease") return Response.json({ error: "no such route" }, { status: 404 });
        return answer(body) ?? Response.json(body.op === "release" ? { released: true } : { held: true, expires_at: Date.now() + 600_000 });
      },
    });
    const post: LeasePost = (p, body) => apiPost({ getCliEndpoint: () => ({ siteUrl: `http://127.0.0.1:${server.port}`, apiToken: "tok" }) } as any, p, body, { exitOnError: false });
    return { asked, post, stop: () => server.stop(true) };
  }

  /** The take is refused `times` times with `message` as a relayed 500, then granted: the command runs under the token
   *  the last run kept, and every ask carries it. */
  async function throughRelayedFaults(message: string, times: number) {
    const dir = mkdtempSync(join(tmpdir(), "repo-lease-"));
    const file = join(dir, "lease-token");
    writeFileSync(file, "kept-by-the-last-run");
    let refused = 0;
    const route = leaseRoute((body) => body.op === "take" && refused++ < times ? Response.json({ error: message }, { status: 500 }) : undefined);
    try {
      const said: string[] = [];
      const code = await runUnderLease({ post: route.post, repository: "o/r", holder: "x", log: (l) => said.push(l), waitMs: 120 * 60_000, tokenFile: file, pollMs: 5, cmd: ["sh", "-c", `touch ${join(dir, "ran")}; exit 6`] });
      expect(code).toBe(6);
      expect(existsSync(join(dir, "ran"))).toBe(true);
      // Never left the line: every ask carried the kept token, and the one release came after the command.
      expect(route.asked).toEqual([...Array(times + 1).fill(["take", "kept-by-the-last-run"]), ["release", "kept-by-the-last-run"]]);
      expect(said.filter((l) => l.startsWith("could not ask for the lease on o/r ("))).toHaveLength(1);
    } finally {
      route.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a write conflict the route relays keeps the place: the same token asks again until the lease comes, and the command runs", async () => {
    // Seven refusals: one more than cliFetch's own resends of a conflict, so the take loop is reached.
    await Promise.all(Object.values(RELAYED_CONFLICTS).map((message) => throughRelayedFaults(message, 7)));
    // cliFetch waits 0.5, 1, 2, 4 and 8 s between its resends of a conflict.
  }, 60_000);

  // ct-111828's Merge left a team's line 8th on the first: Convex's rejected-before-execution for an
  // unclean isolate, which its backend words the second way since b352fab05 (Oct 2026). No list has to hold either.
  test("any other Convex fault the route relays keeps the place, in whatever words, and the command runs with its own exit", async () => {
    await Promise.all(["Selected isolate was not clean", "Couldn't start running this function", "Internal error"].map((message) => throughRelayedFaults(message, 4)));
  }, 30_000);

  test("the lease's own refusal, relayed as a 500, still ends the wait at the first ask", async () => {
    const repository = "acme/acme-app";
    const refusal = `Run run_1 cannot lease ${repository}: neither its workspace nor any of your teams works on it.`;
    const route = leaseRoute(() => Response.json({ error: refusal }, { status: 500 }));
    const dir = mkdtempSync(join(tmpdir(), "repo-lease-"));
    try {
      const err = await runUnderLease({ post: route.post, repository, holder: "x", log: () => {}, require: true, waitMs: 5_000, pollMs: 5, cmd: ["sh", "-c", `touch ${join(dir, "ran")}`] }).then(() => null, (e: Error) => e);
      expect(err?.message).toBe(refusal);
      expect(route.asked.map(([op]) => op)).toEqual(["take"]);
      // Without --require the command runs, told why it has no turn, after the same single ask.
      route.asked.length = 0;
      const said: string[] = [];
      expect(await runUnderLease({ post: route.post, repository, holder: "x", log: (l) => said.push(l), waitMs: 5_000, pollMs: 5, cmd: ["sh", "-c", "exit 5"] })).toBe(5);
      expect(said).toEqual([`running without the repository's turn: ${refusal}`]);
      expect(route.asked.map(([op]) => op)).toEqual(["take"]);
      expect(existsSync(join(dir, "ran"))).toBe(false);
    } finally {
      route.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a 401 ends the wait at once, whatever its words", async () => {
    const route = leaseRoute(() => Response.json({ error: "Unauthorized: this token was revoked" }, { status: 401 }));
    try {
      const err = await runUnderLease({ post: route.post, repository: "o/r", holder: "x", log: () => {}, waitMs: 5_000, pollMs: 5, cmd: ["sh", "-c", "exit 0"] }).then(() => null, (e: Error) => e);
      expect(err?.message).toBe("Unauthorized: this token was revoked");
      expect((err as Error & { status?: number })?.status).toBe(401);
      expect(route.asked.map(([op]) => op)).toEqual(["take"]);
    } finally { route.stop(); }
  });
});

test("cast repo leases says who holds and waits now, then each grant with its wait and hold", async () => {
  const { leaseHistoryText } = await import("./repoLeaseCommand");
  const now = 1_800_000_000_000;
  const text = leaseHistoryText({ repository: "o/r", holder: { holder: "merge C on host", since: now - 120_000 }, waiting: [{ holder: "merge D", since: now - 30_000 }], grants: [
    { holder: "merge C on host", run_id: "th1", granted_at: now - 120_000, waited_ms: 0, held_ms: 120_000, end: null },
    { holder: "merge B", run_id: null, granted_at: now - 900_000, waited_ms: 65_000, held_ms: 600_000, end: "lapsed" },
  ] }, now);
  expect(text).toContain("o/r: held by merge C on host for 2m, 1 waiting");
  expect(text).toContain("holding   merge C on host (run th1)");
  expect(text).toContain("1 ended: mean wait 1m, mean hold 10m");
  const noted = leaseHistoryText({ repository: "o/r", holder: { holder: "landing A", since: now, note: '{"sha":"aaa"}' }, waiting: [{ holder: "landing B", since: now, note: '{"sha":"bbb"}' }], grants: [] }, now);
  expect(noted).toContain('  {"sha":"aaa"}');
  expect(noted).toContain('waiting 0s  landing B\n           {"sha":"bbb"}');
  // A parked place is said after the line, with the time it is kept until; a server from before parks sends none.
  const parked = leaseHistoryText({ repository: "o/r", holder: null, waiting: [], parked: [{ holder: "landing E", since: now - 3_600_000, until: Date.UTC(2027, 0, 15, 11, 30), note: '{"sha":"eee"}' }], grants: [] }, now);
  expect(parked).toContain("o/r: free, 0 waiting, 1 parked");
  expect(parked).toContain('parked  1.0h  landing E, its place kept until 11:30 UTC\n           {"sha":"eee"}');
  expect(leaseHistoryText({ repository: "o/r", holder: null, waiting: [], grants: [] }, now)).toStartWith("o/r: free, 0 waiting\n");
});

test("cast repo leases reads the checkout's own repository when none is named, and says what to do outside one", async () => {
  const { Command } = await import("commander");
  const { registerRepoCommand } = await import("./repoLeaseCommand");
  const dir = mkdtempSync(join(tmpdir(), "repo-leases-"));
  const asked: unknown[] = [];
  const route = Bun.serve({ port: 0, async fetch(req) {
    const body = await req.json() as { repository: string };
    asked.push([new URL(req.url).pathname, body.repository]);
    return Response.json({ repository: body.repository, holder: null, waiting: [], grants: [] });
  } });
  const run = async (...args: string[]) => {
    const program = new Command();
    registerRepoCommand(program, { getCliEndpoint: () => ({ siteUrl: `http://127.0.0.1:${route.port}`, apiToken: "tok" }), detectCurrentSessionId: () => null });
    await program.parseAsync(["repo", "leases", ...args], { from: "user" });
  };
  const cwd = process.cwd();
  const said = spyOn(console, "error").mockImplementation(() => {});
  const printed = spyOn(console, "log").mockImplementation(() => {});
  const exit = spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}`); });
  try {
    process.chdir(dir);
    await expect(run()).rejects.toThrow("exit 2");
    expect(String(said.mock.calls[0]?.[0])).toContain("cast repo leases owner/name");
    Bun.spawnSync(["git", "init", "-q", dir]);
    Bun.spawnSync(["git", "-C", dir, "remote", "add", "origin", "git@github.com:acme/app.git"]);
    await run();
    await run("other/repo");
    expect(asked).toEqual([["/cli/repo-lease/history", "acme/app"], ["/cli/repo-lease/history", "other/repo"]]);
    expect(String(printed.mock.calls[0]?.[0])).toStartWith("acme/app: free");
  } finally {
    process.chdir(cwd);
    for (const spy of [said, printed, exit]) spy.mockRestore();
    route.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
