// End to end: codecast's own change flow (.codecast/flows/change.cast) on its direct path, run by the real runner on
// real git. It goes one way: one review, whose findings reach the session once, then CI on the result (each red
// one a brief of its own) and Land. Nothing leads back to the review. The repository's ship command stands in for `cast ship land`, which asks CI: it
// reads the change's a.txt, and exits 7 with a brief while it is bad. The flow is the file as shipped.
// The server is a fake that plays the reviewer (its verdict lands on the task) and the session, which commits its fix
// in the run's worktree when a brief reaches it; `cast` on PATH answers what the stations ask of it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
  "ws path") [ "$FAKE_WT" = here ] && echo "$PWD/.codecast/worktrees/change-ct-9" || echo "$FAKE_WT" ;;
  "ci gate") echo "$FAKE_GATE" ;;
  "ci early") [ -z "$FAKE_QUICK" ] || grep -q good a.txt || { echo "a quick test: a.txt says bad"; exit 7; } ;;
  "flow landed")
    want=--out; out=$(arg "$@")
    echo "{\\"sha\\": \\"$(git -C "$([ "$FAKE_ORIGIN" = here ] && git remote get-url origin || echo "$FAKE_ORIGIN")" rev-parse main)\\"}" > "$out" ;;
  "flow await-deploy") echo "Live: nothing this run deploys ships its files." ;;
esac
exit 0
`;

// Land on the change's tree: CI is red while a.txt says bad.
const SHIP = `grep -q good a.txt || { echo "packages/a/a.test.ts: a.txt says bad"; exit 7; }; git push -q origin HEAD:main && echo "Landed $(git rev-parse --short HEAD) on main"`;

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

const graph = () => parseWorkflowFile(FLOW);

let worlds = 0;
/** A repository that ships straight to main, with a ship command of its own; the change makes a.txt bad. */
function world(o: { verdicts: string[]; ship?: string; check?: string }) {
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
  const ship = o.ship ?? SHIP;
  fs.writeFileSync(path.join(root, ".codecast", "line.toml"), `[line.commands]\ncheck = ${JSON.stringify(o.check ?? "true")}\nship = ${JSON.stringify(ship)}\n`);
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
  const ciBriefs: string[] = []; // what CI's brief file said as each brief reached the session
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
        const file = path.join(w.runDir, "run-9-ci-brief.md");
        ciBriefs.push(fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "");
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
    ciBriefs,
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
    expect(s.starts("land__ship")).toBe(1);
    expect(git(w.origin, "show", "main:a.txt")).toBe("good");
    // CI is asked about the change's commit before the reviewer starts.
    expect(fs.readFileSync(path.join(w.state, "calls.log"), "utf-8")).toContain("ci early HEAD --into main --run run-9");
    const ran = s.progress().filter((b) => b.node_status === "running").map((b) => b.node_id);
    expect(ran.indexOf("early_ci")).toBeGreaterThan(-1);
    expect(ran.indexOf("early_ci")).toBeLessThan(ran.indexOf("direct_review"));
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

  test("a review's changes reach the session once; the fix goes to Land with no second review", async () => {
    const w = world({ verdicts: ["changes", "approve"] });
    const s = server(w);
    expect(await run(w)).toBe("completed");
    const briefs = s.briefs();
    expect(briefs).toHaveLength(1);
    expect(briefs[0]).toContain("a.txt:1 says bad where the task asks for good");
    expect([s.starts("land__ship"), s.spawned.length]).toEqual([1, 1]);
    expect(git(w.origin, "show", "main:a.txt")).toBe("good");
  }, 120_000);

  test("a red CI goes back to the session even when the reviewer approves", async () => {
    const w = world({ verdicts: ["approve", "approve"] });
    const s = server(w);
    expect(await run(w)).toBe("completed");
    expect(s.briefs()).toHaveLength(1);
    expect(s.briefs()[0]).toContain("run-9-ci-brief.md");
    expect(s.ciBriefs[0]).toContain("a.txt says bad");
    expect(s.spawned).toHaveLength(1);
    expect(git(w.origin, "show", "main:a.txt")).toBe("good");
  }, 120_000);

  for (const verdict of ["approve", "changes"]) {
    test(`a quick test red before the review reaches the session once, ${verdict === "approve" ? "after an approve" : "with the review's findings"}, and Land never sees it`, async () => {
      const w = world({ verdicts: [verdict] });
      process.env.FAKE_QUICK = "1";
      try {
        const s = server(w);
        expect(await run(w)).toBe("completed");
        expect(s.briefs()).toHaveLength(1);
        expect(s.briefs()[0]).toContain("run-9-ci-brief.md");
        expect(s.ciBriefs[0]).toContain("a quick test: a.txt says bad");
        expect(s.briefs()[0].includes("a.txt:1 says bad where the task asks for good")).toBe(verdict === "changes");
        expect([s.starts("land__ship"), s.starts("fixed_ci"), s.starts("direct_ci_red") > 0]).toEqual([1, 1, verdict === "approve"]);
        expect(git(w.origin, "show", "main:a.txt")).toBe("good");
      } finally { delete process.env.FAKE_QUICK; }
    }, 120_000);
  }

  test("with the landing gate off, a change on an unmoved main is checked before it lands, and one no machine can check does not land", async () => {
    const good = (w: ReturnType<typeof world>) => { fs.writeFileSync(path.join(w.wt, "a.txt"), "good\n"); git(w.wt, "commit", "-qam", "good from the start"); };
    const ran = path.join(sandbox, "gate-off-check");
    const checked = world({ verdicts: ["approve"], check: `echo x >> ${ran}` });
    good(checked);
    server(checked);
    expect(await run(checked)).toBe("completed");
    expect(fs.readFileSync(ran, "utf-8")).toBe("x\n");
    // The ship command refuses on the empty mark, as `cast ship land` does (landSplit.ts landingRound).
    const none = world({ verdicts: ["approve"], check: "echo no room; exit 2", ship: `[ -f "${"$"}{FAKE_MARK}" ] && { echo "nothing has judged this change"; exit 2; }; ${SHIP}` });
    good(none);
    process.env.FAKE_MARK = path.join(none.runDir, "rebase-unchecked");
    const s = server(none);
    try { expect(await run(none)).toBe("failed"); } finally { delete process.env.FAKE_MARK; }
    expect(s.ends("land__rebase")).toBeGreaterThan(0);
    expect(git(none.origin, "show", "main:a.txt")).toBe("base");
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
