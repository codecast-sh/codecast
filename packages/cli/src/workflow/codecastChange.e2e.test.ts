// End to end: codecast's own change flow (.codecast/flows/change.cast) on its direct path, run by the real runner on
// real git. Check, Local CI and the review run side by side every round; what any of them finds reaches the session
// as one brief, and the next round runs all three on its fix (ct-112846). Local CI's script is swapped for one that
// reads the change's a.txt, since the real one runs this repository's whole CI; everything else is the file as shipped.
// The server is a fake that plays the reviewer (its verdict lands on the task) and the session, which commits its fix
// in the run's worktree when a brief reaches it; `cast` on PATH answers what the stations ask of it.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFrozenChange } from "./flowChangeFile";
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
  "flow landed")
    want=--out; out=$(arg "$@")
    echo "{\\"sha\\": \\"$(git -C "$FAKE_ORIGIN" rev-parse main)\\"}" > "$out" ;;
  "check --help") ;;
  "check "*)
    # The machine's typecheck: with no room it answers 75; with room it runs until the test lets it end.
    [ -e "$FAKE_STATE/room" ] || { echo "cast: unjudged: a" >&2; exit 75; }
    touch "$FAKE_STATE/checking"
    while [ -e "$FAKE_STATE/hold" ]; do sleep 0.2; done
    grep -q good a.txt || { echo "a.txt(1): bad is not assignable to good"; exit 1; } ;;
  "flow await-deploy") echo "Live: nothing this run deploys ships its files." ;;
esac
exit 0
`;

// Local CI as the flow runs it, on the change's tree: red while a.txt says bad.
const LOCAL_CI = `grep -q good "$(cast ws path $worktree)/a.txt" || { echo "packages/a/a.test.ts: a.txt says bad"; exit 1; }; echo green`;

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
  g.nodes.get("local_ci")!.script = LOCAL_CI;
  return g;
}

let worlds = 0;
/** A repository that ships straight to main, with a check and a ship command of its own; the change makes a.txt bad. */
function world(o: { check: string; verdicts: string[] }) {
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
  fs.writeFileSync(path.join(root, ".codecast", "line.toml"), `[line.commands]\ncheck = ${JSON.stringify(o.check)}\nship = ${JSON.stringify(ship)}\n`);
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
function server(w: ReturnType<typeof world>, on: { reviewed?: () => void; briefed?: () => void } = {}) {
  const calls: Array<{ route: string; body: any }> = [];
  const spawned: any[] = [];
  let verdict: { verdict: string; note: string; at: number } | null = null;
  let messages = 10;
  globalThis.fetch = (async (url: any, init: any) => {
    const route = String(url).replace(/^https?:\/\/[^/]+/, "");
    const body = structuredClone(JSON.parse(init?.body || "{}"));
    calls.push({ route, body });
    if (route === "/cli/workflow-runs/progress" && body.node_id === "direct_review" && body.node_status === "completed") on.reviewed?.();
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
        on.briefed?.();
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

describe("codecast's change flow: Check, Local CI and the review side by side", () => {
  test("a change all three pass lands after one round, with no brief", async () => {
    const w = world({ check: "true", verdicts: ["approve"] });
    fs.writeFileSync(path.join(w.wt, "a.txt"), "good\n");
    git(w.wt, "commit", "-qam", "good from the start");
    const s = server(w);
    expect(await run(w)).toBe("completed");
    expect(s.briefs()).toEqual([]);
    expect(s.spawned).toHaveLength(1);
    expect([s.ends("direct_typecheck"), s.ends("local_ci")]).toEqual([1, 1]);
    expect(git(w.origin, "show", "main:a.txt")).toBe("good");
  }, 120_000);

  test("a red Local CI and a review's changes reach the session as one brief; the next round runs all three and lands", async () => {
    const w = world({ check: "true", verdicts: ["changes", "approve"] });
    const s = server(w);
    expect(await run(w)).toBe("completed");
    const briefs = s.briefs();
    expect(briefs).toHaveLength(1);
    expect(briefs[0]).toContain("a.txt says bad");
    expect(briefs[0]).toContain("a.txt:1 says bad where the task asks for good");
    // Two rounds: each ran the check, Local CI and a fresh reviewer.
    expect([s.ends("direct_typecheck"), s.ends("local_ci"), s.spawned.length]).toEqual([2, 2, 2]);
    expect(git(w.origin, "show", "main:a.txt")).toBe("good");
  }, 120_000);

  test("a Local CI its timeout killed is no finding: the change lands on the check and the review, with no brief", async () => {
    const w = world({ check: "true", verdicts: ["approve"] });
    const s = server(w);
    const g = graph();
    Object.assign(g.nodes.get("local_ci")!, { script: "sleep 60", timeout: 1 });
    expect(await run(w, g)).toBe("completed");
    expect(s.briefs()).toEqual([]);
    expect(s.ends("local_ci")).toBe(1);
  }, 120_000);

  test("a red Local CI goes back to the session even when the reviewer approves", async () => {
    const w = world({ check: "true", verdicts: ["approve", "approve"] });
    const s = server(w);
    expect(await run(w)).toBe("completed");
    expect(s.briefs()).toHaveLength(1);
    expect(s.briefs()[0]).toContain("a.txt says bad");
    expect(s.spawned).toHaveLength(2);
    expect(git(w.origin, "show", "main:a.txt")).toBe("good");
  }, 120_000);

  test("a failed typecheck goes back to the session with the other two's findings", async () => {
    const w = world({ check: `grep -q good "$(cast ws path $worktree)/a.txt" || { echo "a.txt(1): bad is not assignable to good"; exit 1; }`, verdicts: ["approve", "approve"] });
    const s = server(w);
    expect(await run(w)).toBe("completed");
    expect(s.briefs()).toHaveLength(1);
    expect(s.briefs()[0]).toContain("bad is not assignable to good");
    expect(s.briefs()[0]).toContain("a.txt says bad");
    expect(git(w.origin, "show", "main:a.txt")).toBe("good");
  }, 120_000);

  test("no machine to typecheck on stops the run without a brief or a landing", async () => {
    const w = world({ check: "exit 2", verdicts: ["approve"] });
    fs.writeFileSync(path.join(w.wt, "a.txt"), "good\n");
    git(w.wt, "commit", "-qam", "good from the start");
    const s = server(w);
    expect(await run(w)).toBe("failed");
    expect(s.briefs()).toEqual([]);
    expect(s.last()).toBe("direct_unchecked");
    expect(git(w.origin, "show", "main:a.txt")).toBe("base");
  }, 120_000);
});

// The project's check is codecast's own scripts/flow-check.sh, whose `cast check` finds no room until the test makes some.
describe("a typecheck still queued when the review is in (ct-116989)", () => {
  const FLOW_CHECK = `bash ${path.resolve(import.meta.dir, "../../../../scripts/flow-check.sh")}`;
  const queuedWorld = (verdicts: string[], pauseS: string) => {
    process.env.FLOW_CHECK_PAUSE_S = pauseS;
    return world({ check: FLOW_CHECK, verdicts });
  };
  afterEach(() => { delete process.env.FLOW_CHECK_PAUSE_S; });
  const put = (w: ReturnType<typeof world>, name: string) => fs.writeFileSync(path.join(w.state, name), "");
  const asks = (w: ReturnType<typeof world>) => fs.readFileSync(path.join(w.state, "calls.log"), "utf-8").split("\n").filter((l) => l.startsWith("check") && !l.includes("--help")).length;

  test("changes: it is stopped, the brief says it did not run, and the next round typechecks the fix", async () => {
    const w = queuedWorld(["changes", "approve"], "600");
    const s = server(w, { briefed: () => put(w, "room") });
    const began = Date.now();
    expect(await run(w)).toBe("completed");
    expect(Date.now() - began).toBeLessThan(100_000);
    expect(s.briefs()).toHaveLength(1);
    expect(s.briefs()[0]).toContain("The typecheck did not run");
    expect(s.briefs()[0]).toContain("a.txt:1 says bad where the task asks for good");
    expect(s.briefs()[0]).toContain("packages/a/a.test.ts: a.txt says bad");
    // One ask that found no room, and the next round's.
    expect([asks(w), s.ends("direct_typecheck"), s.spawned.length]).toEqual([2, 2, 2]);
    expect(git(w.origin, "show", "main:a.txt")).toBe("good");
  }, 120_000);

  test("changes while it runs: it finishes, and what it found is in the brief", async () => {
    const w = queuedWorld(["changes", "approve"], "600");
    put(w, "room");
    put(w, "hold");
    const s = server(w, { reviewed: () => setTimeout(() => fs.rmSync(path.join(w.state, "hold"), { force: true }), 4_000) });
    expect(await run(w)).toBe("completed");
    expect(s.briefs()).toHaveLength(1);
    expect(s.briefs()[0]).toContain("bad is not assignable to good");
    expect(s.briefs()[0]).not.toContain("did not run");
    expect(asks(w)).toBe(2);
  }, 120_000);

  for (const [verdict, end, last] of [["approve", "completed", null], ["reject", "failed", "direct_rejected"]] as const) test(`${verdict}: it waits for room and gives its verdict, as before`, async () => {
    const w = queuedWorld([verdict], "2");
    fs.writeFileSync(path.join(w.wt, "a.txt"), "good\n");
    git(w.wt, "commit", "-qam", "good from the start");
    const s = server(w, { reviewed: () => setTimeout(() => put(w, "room"), 3_000) });
    expect(await run(w)).toBe(end);
    expect(s.briefs()).toEqual([]);
    expect(fs.existsSync(path.join(w.state, "checking"))).toBe(true);
    expect(s.ends("direct_typecheck")).toBe(1);
    if (last) expect(s.last()).toBe(last);
    expect(git(w.origin, "show", "main:a.txt")).toBe(verdict === "approve" ? "good" : "base");
  }, 120_000);
});
