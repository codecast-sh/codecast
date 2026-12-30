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
import { parseWorkflowFile, validateWorkflow } from "./parser";
import { lineRunDir, runSlug, runWorkflow } from "./runner";
import { pollUntil } from "../test-helpers/pollUntil.js";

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
  "ws path") [ "$FAKE_WT" = here ] && echo "$PWD/.codecast/worktrees/change-ct-9" || echo "$FAKE_WT" ;;
  "ci gate") echo "$FAKE_GATE" ;;
  "flow landed")
    want=--out; out=$(arg "$@")
    echo "{\\"sha\\": \\"$(git -C "$([ "$FAKE_ORIGIN" = here ] && git remote get-url origin || echo "$FAKE_ORIGIN")" rev-parse main)\\"}" > "$out" ;;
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
function world(o: { verdicts: string[]; ship?: string }) {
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
  const ship = o.ship ?? `git push -q origin HEAD:main && echo "Landed $(git rev-parse --short HEAD) on main"`;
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
    progress,
    briefs: () => calls.filter((c) => c.route === "/cli/messages/send" && c.body.to === CONV && isBrief(c.body.body)).map((c) => c.body.body as string),
    /** How many times a station started, or (in a fan-out) finished. */
    starts: (id: string) => progress().filter((b) => b.node_id === id && b.node_status === "running").length,
    ends: (id: string) => progress().filter((b) => b.node_id === id && (b.node_status === "completed" || b.node_status === "failed")).length,
    last: () => progress().filter((b) => b.current_node_id).at(-1)?.current_node_id,
  };
}

async function run(w: ReturnType<typeof world>, g = graph(), runId = "run-9") {
  const tip = git(w.root, "rev-parse", "feat");
  writeFrozenChange(w.runDir, { source: "branch", session: CONV.slice(0, 7), conversation: CONV, base: git(w.root, "rev-parse", "main"), tip, branch: "feat", worktree: "change-ct-9", paths: ["a.txt"], shared: [], held: [] });
  console.log = process.env.SHOW_RUN ? origLog : () => {};
  try {
    return await runWorkflow(g, { cwd: w.root, taskId: "ct-9", runId, runSession: "conv_run", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1 });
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

  test("a Land no verdict covers stops there: nothing leads back to the review", async () => {
    const w = world({ verdicts: ["approve"], ship: `echo "no review covers it"; exit 8` });
    fs.writeFileSync(path.join(w.wt, "a.txt"), "good\n");
    git(w.wt, "commit", "-qam", "good from the start");
    const s = server(w);
    expect(await run(w)).toBe("failed");
    expect([s.last(), s.spawned.length, s.briefs()]).toEqual(["direct_unreviewed", 1, []]);
    expect(git(w.origin, "show", "main:a.txt")).toBe("base");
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

  test("CI's script asks again when its wait is killed from outside, and takes CI's own answer; killed every time, Land asks", () => {
    const script = path.resolve(import.meta.dir, "../../../../.codecast/flows/change/pool_ci.sh");
    // `kills`: how many waits the machine kills before CI's answer, `then`, is read.
    const ci = (kills: number, then: number, signal = "TERM") => {
      const dir = fs.mkdtempSync(path.join(sandbox, "killed-"));
      const bin = path.join(dir, "bin"), wt = path.join(dir, "wt"), asked = path.join(dir, "asked");
      fs.mkdirSync(bin); fs.mkdirSync(path.join(wt, "packages/cli/src"), { recursive: true });
      fs.writeFileSync(path.join(wt, "packages/cli/src/ciCommand.ts"), `command("judge")`);
      fs.writeFileSync(path.join(bin, "bun"), `#!/bin/sh\necho x >> "${asked}"\n[ "$(wc -l < "${asked}")" -le ${kills} ] && kill -${signal} $$\nexit ${then}\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const outcome = path.join(dir, "outcome");
      const code = spawnSync("sh", [script], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_STATE: sandbox, FAKE_WT: wt, FAKE_GATE: JSON.stringify({ on: true, repository: "o/r" }, null, 2), CAST_STATION_OUTCOME: outcome, run_dir: dir }, encoding: "utf-8" }).status;
      return [code, fs.readFileSync(asked, "utf-8").length / 2, fs.existsSync(outcome) ? fs.readFileSync(outcome, "utf-8").trim() : ""];
    };
    expect(ci(0, 0)).toEqual([0, 1, ""]);
    expect(ci(1, 0)).toEqual([0, 2, ""]);
    expect(ci(2, 1, "KILL")).toEqual([1, 3, ""]); // red stays red
    expect(ci(3, 0)).toEqual([0, 3, "carried"]);
  });

  test("a red CI goes back to the session even when the reviewer approves", async () => {
    const w = world({ verdicts: ["approve", "approve"] });
    const s = server(w);
    expect(await run(w)).toBe("completed");
    expect(s.briefs()).toHaveLength(1);
    expect(s.briefs()[0]).toContain("a.txt says bad");
    expect(s.spawned).toHaveLength(1);
    expect(git(w.origin, "show", "main:a.txt")).toBe("good");
  }, 120_000);

  // The flow as shipped takes no place in the machine's line yet: a cast from before the slot refuses a flow that names
  // it, so the attribute goes on CI once every machine has this one. This is the flow as it then reads.
  test("with CI in the machine's line, two runs on a machine that takes one check one after the other, each after its own review, however short the station's clock", async () => {
    const worlds = [world({ verdicts: [] }), world({ verdicts: [] })];
    for (const w of worlds) {
      fs.writeFileSync(path.join(w.wt, "a.txt"), "good\n");
      git(w.wt, "commit", "-qam", "good from the start");
    }
    Object.assign(process.env, { FAKE_WT: "here", FAKE_ORIGIN: "here", CAST_CHANGE_CHECKS_MAX: "1" });
    const started = path.join(sandbox, "ci-started"), go = path.join(sandbox, "ci-go");
    const s = server(worlds[0]!);
    const g = () => {
      const flow = graph();
      Object.assign(flow.nodes.get("direct_ci")!, { machine_slot: "change_checks", timeout: 4, script: `echo "$run_id" >> ${started}; until [ -e ${go}-$run_id ]; do sleep 0.05; done; ${CI}` });
      expect(validateWorkflow(flow)).toEqual([]);
      return flow;
    };
    const order = () => (fs.existsSync(started) ? fs.readFileSync(started, "utf-8").trim().split("\n") : []);
    const waiting = () => s.progress().filter((b) => b.node_id === "direct_ci" && /^Waiting for room on .*: 1st in line/.test(b.result_preview ?? "")).map((b) => b.run_id);
    try {
      const over: string[] = [];
      const runs = ["run-a", "run-b"].map((id, i) => run(worlds[i]!, g(), id).finally(() => over.push(id)));
      await pollUntil(() => order().length === 1 && waiting().length > 0, "one run to check and the other to wait", { ms: 60_000 });
      const [first] = order() as [string];
      const second = first === "run-a" ? "run-b" : "run-a";
      expect(new Set(waiting())).toEqual(new Set([second]));
      expect(s.spawned).toHaveLength(2);
      fs.writeFileSync(`${go}-${first}`, "");
      await pollUntil(() => order().length === 2, "the second run to check", { ms: 30_000 });
      expect(order()).toEqual([first, second]);
      fs.writeFileSync(`${go}-${second}`, "");
      expect(await Promise.all(runs)).toEqual(["completed", "completed"]);
      expect(over).toHaveLength(2);
      for (const w of worlds) expect(git(w.origin, "show", "main:a.txt")).toBe("good");
    } finally {
      delete process.env.CAST_CHANGE_CHECKS_MAX;
    }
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
