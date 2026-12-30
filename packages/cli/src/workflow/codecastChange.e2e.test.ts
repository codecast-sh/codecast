// End to end: codecast's own change flow (.codecast/flows/change.cast) on its direct path, run by the real runner on
// real git. It goes one way: one review, whose findings reach the session once, then CI on the result (each red
// one a brief of its own), then Land. Nothing leads back to the review. CI's script is swapped for one that reads the change's a.txt, since the real
// one asks the CI pool; everything else is the file as shipped.
// The server is a fake that plays the reviewer (its verdict lands on the task) and the session, which commits its fix
// in the run's worktree when a brief reaches it; `cast` on PATH answers what the stations ask of it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFrozenChange } from "./flowChangeFile";
import { landingRound } from "./landSplit";
import { parseWorkflowFile } from "./parser";
import { lineRunDir, runSlug, runWorkflow } from "./runner";

const ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const CONV = "jx7ccccccccccccccccccccccccccccc1";
const FLOW = path.resolve(import.meta.dir, "../../../../.codecast/flows/change.cast");
const saved: Record<string, string | undefined> = {};
let sandbox = "";
let origFetch: typeof fetch;
let origLog: typeof console.log;

const FAKE_CAST = `#!/bin/sh
echo "$*" >> "$FAKE_STATE/calls.log"
arg() { prev=""; for a in "$@"; do [ "$prev" = "$want" ] && { echo "$a"; return; }; prev="$a"; done; }
case "$1 $2" in
  "ws path") echo "$FAKE_WT" ;;
  "ci gate") echo "$FAKE_GATE" ;;
  "flow landed")
    want=--out; out=$(arg "$@")
    echo "{\\"sha\\": \\"$(git -C "$FAKE_ORIGIN" rev-parse main)\\"}" > "$out" ;;
  "flow await-deploy") echo "Live: nothing this run deploys ships its files." ;;
esac
exit 0
`;

// CI on the change's tree: red while a.txt says bad.
const CI = `grep -q good "$(cast ws path $worktree)/a.txt" || { echo "packages/a/a.test.ts: a.txt says bad"; exit 1; }; echo green`;

beforeAll(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-codecast-change-e2e-")));
  const bin = path.join(sandbox, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "cast"), FAKE_CAST, { mode: 0o755 });
  for (const [k, v] of Object.entries({ ...ENV, HOME: sandbox, CODECAST_DIR: path.join(sandbox, ".codecast"), PATH: `${bin}:${process.env.PATH}` })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  origFetch = globalThis.fetch;
  origLog = console.log;
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  globalThis.fetch = origFetch;
  console.log = origLog;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: { ...process.env, ...ENV } }).trim();

function graph() {
  const g = parseWorkflowFile(FLOW);
  g.nodes.get("direct_ci")!.script = CI;
  return g;
}

let worlds = 0;
/** A repository that ships straight to main, with a ship command of its own; the change makes a.txt bad. */
function world(o: { verdicts: string[] }) {
  const n = ++worlds;
  const origin = path.join(sandbox, `origin-${n}.git`);
  const root = path.join(sandbox, `repo-${n}`);
  const state = path.join(sandbox, `state-${n}`);
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, "calls.log"), "");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, root], { env: { ...process.env, ...ENV } });
  git(root, "checkout", "-q", "-b", "main");
  fs.mkdirSync(path.join(root, ".codecast"));
  fs.writeFileSync(path.join(root, ".codecast", "workspace.toml"), `[ship]\nmode = "direct"\n`);
  const ship = `git push -q origin HEAD:main && echo "Landed $(git rev-parse --short HEAD) on main"`;
  fs.writeFileSync(path.join(root, ".codecast", "line.toml"), `[line.commands]\ncheck = "true"\nship = ${JSON.stringify(ship)}\n`);
  fs.writeFileSync(path.join(root, ".gitignore"), ".codecast/worktrees/\n");
  fs.writeFileSync(path.join(root, "a.txt"), "base\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  git(root, "push", "-q", "origin", "main");
  git(root, "checkout", "-q", "-b", "feat");
  fs.writeFileSync(path.join(root, "a.txt"), "bad\n");
  git(root, "commit", "-qam", "the change");
  git(root, "checkout", "-q", "main");
  const wt = path.join(root, ".codecast", "worktrees", "change-ct-9");
  git(root, "worktree", "add", "-q", wt, "feat");
  Object.assign(process.env, { CODECAST_DIR: path.join(sandbox, `.codecast-${n}`), FAKE_STATE: state, FAKE_WT: wt, FAKE_ORIGIN: origin });
  const runDir = lineRunDir(root, runSlug(graph(), { task_id: "ct-9" }, "run"));
  return { root, origin, wt, state, runDir, verdicts: [...o.verdicts] };
}

const isBrief = (body: string) => !/ is over: | stopped at |^Decide: /.test(body);

/** The server: each reviewer leaves the next queued verdict on the task; the session fixes a.txt when a brief reaches it. */
function server(w: ReturnType<typeof world>) {
  const calls: Array<{ route: string; body: any }> = [];
  const spawned: any[] = [];
  let verdict: { verdict: string; note: string; at: number } | null = null;
  let messages = 10;
  globalThis.fetch = (async (url: any, init: any) => {
    const route = String(url).replace(/^https?:\/\/[^/]+/, "");
    const body = structuredClone(JSON.parse(init?.body || "{}"));
    calls.push({ route, body });
    const reply = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (route === "/cli/work/get") return reply({ title: "Make a.txt good", status: "in_progress", ...(verdict ? { review_verdict: verdict } : {}) });
    if (route === "/cli/spawn") {
      spawned.push(body);
      const v = w.verdicts.shift() ?? "approve";
      verdict = { verdict: v, note: v === "changes" ? "a.txt:1 says bad where the task asks for good" : "Reads right.", at: Date.now() };
      return reply({ conversation_id: `conv_review_${spawned.length}`, short_id: `rev${spawned.length}` });
    }
    if (route === "/cli/inbox") {
      const id = body.session_ids?.[0];
      return reply({ sessions: [{ id, work_state: "done", is_live: id === CONV, is_killed: false, message_count: id === CONV ? messages : 4, ...(id === CONV ? {} : { thread_state_status: "done" }) }] });
    }
    if (route === "/cli/sessions/state/get") return reply(body.session === CONV ? null : { state: "Reviewed", status: "done", at: Date.now() });
    if (route === "/cli/messages/send") {
      if (body.to === CONV && isBrief(body.body)) {
        fs.writeFileSync(path.join(w.wt, "a.txt"), "good\n");
        git(w.wt, "commit", "-qam", "make a.txt good");
      }
      messages += 3;
      return reply({ ok: true });
    }
    return reply({ ok: true });
  }) as typeof fetch;
  const progress = () => calls.filter((c) => c.route === "/cli/workflow-runs/progress").map((c) => c.body);
  return {
    spawned,
    briefs: () => calls.filter((c) => c.route === "/cli/messages/send" && c.body.to === CONV && isBrief(c.body.body)).map((c) => c.body.body as string),
    /** How many times a station started, or (in a fan-out) finished. */
    starts: (id: string) => progress().filter((b) => b.node_id === id && b.node_status === "running").length,
    ends: (id: string) => progress().filter((b) => b.node_id === id && (b.node_status === "completed" || b.node_status === "failed")).length,
    last: () => progress().filter((b) => b.current_node_id).at(-1)?.current_node_id,
  };
}

async function run(w: ReturnType<typeof world>, g = graph()) {
  const tip = git(w.root, "rev-parse", "feat");
  writeFrozenChange(w.runDir, { source: "branch", session: CONV.slice(0, 7), conversation: CONV, base: git(w.root, "rev-parse", "main"), tip, branch: "feat", worktree: "change-ct-9", paths: ["a.txt"], shared: [], held: [] });
  console.log = process.env.SHOW_RUN ? origLog : () => {};
  try {
    return await runWorkflow(g, { cwd: w.root, taskId: "ct-9", runId: "run-9", runSession: "conv_run", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1 });
  } finally {
    console.log = origLog;
  }
}

describe("codecast's change flow: one review, one fix, CI, Land", () => {
  test("a change both pass lands after one round, with no brief", async () => {
    const w = world({ verdicts: ["approve"] });
    fs.writeFileSync(path.join(w.wt, "a.txt"), "good\n");
    git(w.wt, "commit", "-qam", "good from the start");
    const s = server(w);
    expect(await run(w)).toBe("completed");
    expect(s.briefs()).toEqual([]);
    expect(s.spawned.map((b) => b.agent_type)).toEqual(["codex"]);
    expect(s.ends("direct_ci")).toBe(1);
    expect(git(w.origin, "show", "main:a.txt")).toBe("good");
  }, 120_000);

  test("a review's changes reach the session once; the fix goes to CI and lands with no second review", async () => {
    const w = world({ verdicts: ["changes", "approve"] });
    const s = server(w);
    expect(await run(w)).toBe("completed");
    const briefs = s.briefs();
    expect(briefs).toHaveLength(1);
    expect(briefs[0]).toContain("a.txt:1 says bad where the task asks for good");
    expect([s.ends("direct_ci"), s.spawned.length]).toEqual([1, 1]);
    expect(git(w.origin, "show", "main:a.txt")).toBe("good");
  }, 120_000);

  test("a CI that gave no verdict lands nothing, whatever the reviewer says", async () => {
    for (const ci of [{ script: "sleep 60", timeout: 1 }, { script: "exit 4" }]) {
      const w = world({ verdicts: ["approve"] });
      const s = server(w);
      const g = graph();
      Object.assign(g.nodes.get("direct_ci")!, ci);
      expect(await run(w, g)).toBe("failed");
      expect(s.briefs()).toEqual([]);
      expect(s.last()).toBe("direct_untested");
      expect(git(w.origin, "show", "main:a.txt")).toBe("base");
    }
  }, 120_000);

  test("CI's script leaves a change it could not test to Land only while the landing gate is on, and Land sends it back if the gate goes off before it reads it", async () => {
    const script = path.resolve(import.meta.dir, "../../../../.codecast/flows/change/pool_ci.sh");
    // No worktree on this machine: the script has nothing to test.
    const ci = (on: boolean | null) => {
      const runDir = fs.mkdtempSync(path.join(sandbox, "carry-"));
      const gate = on === null ? "" : JSON.stringify({ on, repository: "o/r" }, null, 2);
      const code = spawnSync("sh", [script], { cwd: sandbox, env: { ...process.env, FAKE_STATE: sandbox, FAKE_WT: "", FAKE_GATE: gate, CAST_STATION_OUTCOME: "", run_dir: runDir }, encoding: "utf-8" }).status;
      return { code, land: (now: boolean) => landingRound({ pr: null, repository: "o/r", runDir, post: async () => ({ on: now, name: "ci" }) }) };
    };
    expect([ci(false).code, ci(null).code]).toEqual([4, 4]);
    const carried = ci(true);
    expect(carried.code).toBe(0);
    expect(await carried.land(true)).toEqual({ gate: { on: true, name: "ci" } });
    expect(await carried.land(false)).toMatchObject({ code: 3 });
  });

  test("a wait for CI that the machine killed is taken up again once, and never stops the run as untested", () => {
    const script = path.resolve(import.meta.dir, "../../../../.codecast/flows/change/pool_ci.sh");
    // The tree's own `cast ci judge`, killed as earlyoom does for its first `kills` waits, then answering `code`.
    const wait = (kills: number, code: number) => {
      const wt = fs.mkdtempSync(path.join(sandbox, "killed-")), runDir = fs.mkdtempSync(path.join(sandbox, "killed-run-"));
      fs.mkdirSync(path.join(wt, "packages/cli/src"), { recursive: true });
      fs.writeFileSync(path.join(wt, "packages/cli/src/ciCommand.ts"), 'command("judge")');
      fs.writeFileSync(path.join(wt, "packages/cli/src/index.ts"), `import fs from "fs";
        fs.appendFileSync("asks", "x");
        if (fs.readFileSync("asks", "utf-8").length <= ${kills}) { process.kill(process.pid, "SIGTERM"); await Bun.sleep(5000); }
        process.exit(${code});`);
      const env = { ...process.env, FAKE_STATE: sandbox, FAKE_WT: wt, FAKE_GATE: JSON.stringify({ on: true, repository: "o/r" }, null, 2), CAST_STATION_OUTCOME: path.join(runDir, "outcome"), run_dir: runDir, default_branch: "main", run_id: "r1" };
      const status = spawnSync("sh", [script], { cwd: sandbox, env, encoding: "utf-8" }).status;
      return { status, asks: fs.readFileSync(path.join(wt, "asks"), "utf-8").length, carried: fs.existsSync(path.join(runDir, "outcome")) };
    };
    expect(wait(0, 0)).toEqual({ status: 0, asks: 1, carried: false });
    expect(wait(1, 0)).toEqual({ status: 0, asks: 2, carried: false });
    expect(wait(1, 1)).toEqual({ status: 1, asks: 2, carried: false });
    expect(wait(9, 0)).toEqual({ status: 0, asks: 2, carried: true });
  }, 60_000);

  test("a red CI goes back to the session even when the reviewer approves", async () => {
    const w = world({ verdicts: ["approve", "approve"] });
    const s = server(w);
    expect(await run(w)).toBe("completed");
    expect(s.briefs()).toHaveLength(1);
    expect(s.briefs()[0]).toContain("a.txt says bad");
    expect(s.spawned).toHaveLength(1);
    expect(git(w.origin, "show", "main:a.txt")).toBe("good");
  }, 120_000);

  test("a rejected change lands nothing, with CI green", async () => {
    const w = world({ verdicts: ["reject"] });
    fs.writeFileSync(path.join(w.wt, "a.txt"), "good\n");
    git(w.wt, "commit", "-qam", "good from the start");
    const s = server(w);
    expect(await run(w)).toBe("failed");
    expect(s.briefs()).toEqual([]);
    expect(s.last()).toBe("direct_rejected");
    expect(git(w.origin, "show", "main:a.txt")).toBe("base");
  }, 120_000);
});
