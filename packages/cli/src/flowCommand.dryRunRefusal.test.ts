// ct-116700: `cast flow run --dry-run` refuses what the real start refuses, in the same words and with the same exit
// code, and touches nothing. Each case runs the same command twice against a real repository, dry and real.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Command } from "commander";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerFlowCommands, type FlowDeps } from "./flowCommand";
import { pushChangeBranch, pushRefusalOf } from "./workflow/placedChange";
import { deviceId } from "./remote/device";
import { askAnywhere, checkFlowStart } from "./flowStartChecks";
import { parseWorkflowSource } from "./workflow/parser";
import { lineRunsRoot } from "./workflow/runDirs";
import { claimCheckoutRun } from "./workflow/checkoutRunHold";
import { headRef, readHead } from "./snapshotRefs.js";

setDefaultTimeout(60_000);

const tmp: string[] = [];
const saved = { cache: process.env.CODECAST_FLOWS_CACHE, dir: process.env.CODECAST_DIR };
afterEach(() => {
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  for (const [k, v] of [["CODECAST_FLOWS_CACHE", saved.cache], ["CODECAST_DIR", saved.dir]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
const mkdtemp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flow-dry-refusal-"))); tmp.push(d); return d; };
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A clone of a bare origin, with a flow of its own that takes a branch, and a committed branch `feature`. */
function repo(): { root: string; origin: string } {
  const origin = mkdtemp();
  const root = mkdtemp();
  git(origin, "init", "-q", "--bare", "-b", "main");
  git(root, "init", "-q", "-b", "main");
  git(root, "remote", "add", "origin", origin);
  fs.mkdirSync(path.join(root, ".codecast", "flows"), { recursive: true });
  fs.writeFileSync(path.join(root, ".codecast", "flows", "ship-now.cast"), `digraph ship_now {
  graph [kind="line", label="Ship now", takes="task,branch"]
  start [shape=Mdiamond]
  review [label="Review", prompt="Read the change."]
  exit [shape=Msquare]
  start -> review -> exit
}
`);
  fs.writeFileSync(path.join(root, ".gitignore"), ".codecast/worktrees/\n.codecast/workspaces/\n");
  fs.writeFileSync(path.join(root, "a.txt"), "a\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "first");
  git(root, "push", "-q", "-u", "origin", "main");
  git(root, "switch", "-q", "-c", "feature");
  fs.writeFileSync(path.join(root, "a.txt"), "changed\n");
  git(root, "commit", "-qam", "change");
  git(root, "switch", "-q", "main");
  return { root, origin };
}

/** Worktree `name` as an earlier run made it an hour ago, on `feature`. */
function runTree(root: string, name: string): string {
  const tree = path.join(root, ".codecast", "worktrees", name);
  git(root, "worktree", "add", "-q", tree, "feature");
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(path.join(tree, ".git"), old, old);
  return tree;
}

type World = { cwd: string; runs?: Record<string, unknown>; tasks?: Record<string, unknown>; liveRun?: string; role?: unknown };
type Ran = { code: number | null; out: string; err: string; posted: string[] };

/** `cast flow run ship-now <args>`, in this process over a stub server; `code` is null when it finished without exiting. */
async function run(w: World, ...args: string[]): Promise<Ran> {
  process.env.CODECAST_FLOWS_CACHE = mkdtemp();
  process.env.CODECAST_DIR ??= mkdtemp();
  const [out, err, posted]: [string[], string[], string[]] = [[], [], []];
  const deps: FlowDeps = {
    cliPost: async (route, body) => {
      posted.push(route);
      if (route === "/cli/workflows/pool") return { flows: [], default_flow: null };
      if (route === "/cli/work/get") return w.tasks?.[body.short_id] ?? null;
      if (route === "/cli/workflow-runs/list") return body.run_id ? { runs: w.runs?.[body.run_id] ? [w.runs[body.run_id]] : [] } : { runs: w.liveRun ? [{ status: w.liveRun }] : [] };
      if (route === "/cli/workflow-runs/live-on-device") return { runs: [] };
      throw new Error(`not asked: ${route}`);
    },
    callingSession: () => undefined,
    subjectSession: async () => undefined,
    realCwd: () => w.cwd,
    readWorkspace: async () => ({ kind: "personal" }),
    directoryWorkspace: async () => ({ ws: { kind: "personal" }, ownsDefault: false, personal: false }),
    writeWorkspace: async () => ({ kind: "personal" }),
    requireFlows: async () => {},
    ownRole: async () => w.role ?? null,
  };
  const program = new Command().exitOverride();
  registerFlowCommands(program, deps);
  const [log, error, exit, cwd] = [console.log, console.error, process.exit, process.cwd()];
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  console.error = (...a: unknown[]) => void err.push(a.join(" "));
  let code = null as number | null;
  process.exit = ((c?: number) => { code = c ?? 0; throw new Error("exit"); }) as typeof process.exit;
  process.chdir(w.cwd);
  try {
    await program.parseAsync(["node", "cast", "flow", "run", "ship-now", ...args]).catch((e: Error) => { if (code === null) throw e; });
  } finally {
    [console.log, console.error, process.exit] = [log, error, exit];
    process.chdir(cwd);
  }
  const plain = (s: string[]) => s.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  return { code, out: plain(out), err: plain(err), posted };
}

/** Every worktree's index, which a plain `git status` rewrites once a file's time moved. */
const indexes = (root: string) => git(root, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9)).filter((t) => fs.existsSync(t))
  .map((t) => createHash("sha256").update(fs.readFileSync(git(t, "rev-parse", "--path-format=absolute", "--git-path", "index"))).digest("hex"));

/** The ref on this checkout's snapshot chain, when it stands where the chain's own file says; any other ref counts as a change. */
const chainRef = (root: string) => {
  const ref = headRef(path.join(root, ".git"));
  const head = readHead(path.join(root, ".git", "codecast"));
  return head && git(root, "for-each-ref", "--format=%(objectname)", ref) === head.sha ? ref : "";
};

/** Everything a dry run must leave alone: refs, worktrees with their branches, and the files under .git/codecast, but for
 *  what a read of the uncommitted files keeps: its snapshot chain's files there (treeSnapshot.ts) and the one ref on
 *  that chain's head, which keeps git from clearing it away (snapshotRefs.ts). */
const state = (root: string, origin: string) => JSON.stringify([
  git(root, "for-each-ref").split("\n").filter((l) => !l.endsWith(`\t${chainRef(root)}`)).join("\n"), indexes(root), git(root, "worktree", "list", "--porcelain"), git(origin, "for-each-ref"),
  fs.existsSync(path.join(root, ".git", "codecast")) ? fs.readdirSync(path.join(root, ".git", "codecast"), { recursive: true }).map(String).filter((f) => !f.startsWith("wip.")).sort() : [],
  fs.existsSync(path.join(root, ".git", "worktrees")) ? fs.readdirSync(path.join(root, ".git", "worktrees")).sort() : [],
]);

/** Both ways refuse with exit 1 and the same last word, and the dry one moves nothing. */
async function bothRefuse(r: { root: string; origin: string }, w: World, args: string[], words: string): Promise<void> {
  const before = state(r.root, r.origin);
  const dry = await run(w, ...args, "--dry-run");
  expect(state(r.root, r.origin)).toBe(before);
  const real = await run(w, ...args);
  expect(real.err).toContain(words);
  expect(real.code).toBe(1);
  expect(dry.err).toBe(real.err);
  expect(dry.code).toBe(1);
  expect(dry.out).toContain("Nothing started (--dry-run).");
  // Read by queries alone: the live-on-device route also fails stranded runs.
  expect(dry.posted).not.toContain("/cli/workflow-runs/live-on-device");
  // Refused before anything is made: no task is created on the way.
  expect(real.posted).toEqual(dry.posted);
}

describe("cast flow run --dry-run refuses what the real start refuses", () => {
  test("the branch is checked out in another worktree", async () => {
    const r = repo();
    const author = path.join(mkdtemp(), "author");
    git(r.root, "worktree", "add", "-q", author, "feature");
    await bothRefuse(r, { cwd: r.root }, ["--branch", "feature"], `feature is checked out in ${author}, which no run made`);
  });

  test("the branch is checked out in the caller's own worktree, with uncommitted files", async () => {
    const r = repo();
    const author = path.join(mkdtemp(), "author");
    git(r.root, "worktree", "add", "-q", author, "feature");
    fs.writeFileSync(path.join(author, "a.txt"), "half done\n");
    await bothRefuse(r, { cwd: author }, ["--branch", "feature"], `feature is checked out in your worktree ${author}, with uncommitted files (a.txt)`);
  });

  test("the branch is checked out in the main checkout", async () => {
    const r = repo();
    git(r.root, "switch", "-q", "feature");
    await bothRefuse(r, { cwd: r.root }, ["--branch", "feature"], "feature is checked out in the main checkout");
  });

  test("a run of the task is live", async () => {
    const r = repo();
    await bothRefuse(r, { cwd: r.root, liveRun: "running", tasks: { "ct-7": { short_id: "ct-7" } } }, ["--task", "ct-7", "--branch", "feature"], "A run of ct-7 is live (running)");
  });

  test("no such branch, and no such task", async () => {
    const r = repo();
    await bothRefuse(r, { cwd: r.root }, ["--branch", "nobody"], "No branch nobody here or on origin");
    await bothRefuse(r, { cwd: r.root }, ["--branch", "feature", "--task", "ct-404"], "Task not found: ct-404");
  });

  test("the branch has nothing main lacks: made from main, or landed since", async () => {
    const r = repo();
    git(r.root, "branch", "empty", "main");
    await bothRefuse(r, { cwd: r.root }, ["--branch", "empty"], "empty has no commits that main lacks");
    git(r.root, "push", "-q", "origin", "feature", "feature:main");
    await bothRefuse(r, { cwd: r.root }, ["--branch", "feature"], "feature has no commits that main lacks");
  });

  test("the session speaks for a role that does not start work on its own", async () => {
    const r = repo();
    await bothRefuse(r, { cwd: r.root, role: { name: "Ada", handle: "ada", starts_on_its_own: false } }, ["--branch", "feature"], "Ada (@ada) does not start work on its own");
  });

  test("an earlier run's worktree holds uncommitted work", async () => {
    const r = repo();
    const tree = runTree(r.root, "ship-now-ct-7");
    fs.writeFileSync(path.join(tree, "a.txt"), "left over\n");
    await bothRefuse(r, { cwd: r.root, tasks: { "ct-7": { short_id: "ct-7" } } }, ["--task", "ct-7", "--branch", "feature"], "holds uncommitted work from an earlier run");
  });

  // ct-119251: the start committed a worktree's whole uncommitted state onto its branch, then refused over this list.
  test("an earlier run's worktree on another branch is on the never-touch list, or holds files the task's sessions did not write", async () => {
    const r = repo();
    git(r.root, "branch", "second", "feature");
    const tree = runTree(r.root, "ship-now-ct-7");
    fs.writeFileSync(path.join(tree, "a.txt"), "somebody's\n");
    fs.writeFileSync(path.join(tree, "saved.txt"), "somebody's\n");
    git(tree, "add", "a.txt");
    const w = { cwd: r.root, tasks: { "ct-7": { short_id: "ct-7" } } };
    await bothRefuse(r, w, ["--task", "ct-7", "--branch", "second"], "2 uncommitted files that no session of ct-7 alone is known to have written (a.txt, saved.txt)");
    expect(git(tree, "status", "--porcelain")).toBe("M  a.txt\n?? saved.txt");
    process.env.CODECAST_DIR = mkdtemp();
    fs.writeFileSync(path.join(process.env.CODECAST_DIR, "host-trees.json"), JSON.stringify({ hold: { paths: [tree] } }));
    await bothRefuse(r, w, ["--task", "ct-7", "--branch", "second"], "on this host's never-touch list");
    // On the change's own branch too, where a start would reset it.
    git(tree, "reset", "-q", "--hard");
    fs.rmSync(path.join(tree, "saved.txt"));
    await bothRefuse(r, w, ["--task", "ct-7", "--branch", "feature"], "on this host's never-touch list");
  });

  test("the caller stands in the run's own earlier worktree, which stays on its branch", async () => {
    const r = repo();
    const tree = runTree(r.root, "ship-now-ct-7");
    const w = { cwd: tree, tasks: { "ct-7": { short_id: "ct-7" } } };
    await bothRefuse(r, w, ["--task", "ct-7", "--branch", "feature"], `and this command runs inside it: run it again from ${r.root}`);
    fs.writeFileSync(path.join(tree, "a.txt"), "half done\n");
    await bothRefuse(r, w, ["--task", "ct-7", "--branch", "feature"], `run it again from ${r.root}`);
    git(tree, "restore", "a.txt");
    // So too when that worktree is on another branch, which the start would release under the caller.
    git(r.root, "branch", "second", "feature");
    await bothRefuse(r, w, ["--task", "ct-7", "--branch", "second"], `run it again from ${r.root}`);
    expect(git(tree, "branch", "--show-current")).toBe("feature");
    // From there it goes through.
    expect((await run({ ...w, cwd: r.root }, "--task", "ct-7", "--branch", "feature", "--dry-run")).code).toBeNull();
  });

  test("an earlier run's worktree has the branch, and the caller is in another checkout than the one it was made from", async () => {
    const r = repo();
    const tree = runTree(r.root, "ship-now-ct-7");
    const linked = path.join(mkdtemp(), "linked");
    git(r.root, "worktree", "add", "-q", "--detach", linked, "main");
    await bothRefuse(r, { cwd: linked, tasks: { "ct-7": { short_id: "ct-7" } } }, ["--task", "ct-7", "--branch", "feature"], `${tree} is the worktree an earlier run of this change made, which the run takes over, and this command runs in another checkout: run it again from ${r.root}`);
  });

  test("an earlier run's worktree is on no branch and holds a commit or a file of its own", async () => {
    const r = repo();
    const tree = runTree(r.root, "ship-now-ct-7");
    git(tree, "switch", "-q", "--detach");
    const w = { cwd: r.root, tasks: { "ct-7": { short_id: "ct-7" } } };
    fs.writeFileSync(path.join(tree, "a.txt"), "only here\n");
    await bothRefuse(r, w, ["--task", "ct-7", "--branch", "feature"], `The run's worktree ${tree} is on no branch`);
    git(tree, "commit", "-qam", "never pushed");
    await bothRefuse(r, w, ["--task", "ct-7", "--branch", "feature"], `The run's worktree ${tree} is on no branch`);
  });

  test("another run's worktree has the branch, its run live; once that run ended, a start releases it", async () => {
    const r = repo();
    runTree(r.root, "ship-now-ct-9");
    const runs = path.join(lineRunsRoot(r.root), "ship-now-ct-9", "runs");
    fs.mkdirSync(runs, { recursive: true });
    fs.writeFileSync(path.join(runs, "run9.json"), JSON.stringify({ context: {} }));
    const ran = (status: string) => ({ cwd: r.root, runs: { run9: { status, runner_device: deviceId() } } });
    await bothRefuse(r, ran("paused"), ["--branch", "feature"], "feature is checked out by worktree ship-now-ct-9, where a run is live (paused)");
    const before = state(r.root, r.origin);
    const dry = await run(ran("completed"), "--branch", "feature", "--dry-run");
    expect(dry.code).toBeNull();
    expect(dry.out).toContain("a start would release worktree ship-now-ct-9");
    expect(dry.posted).not.toContain("/cli/workflow-runs/live-on-device");
    expect(state(r.root, r.origin)).toBe(before);
  });

  test("another pass holds the shared checkout", async () => {
    const r = repo();
    fs.writeFileSync(path.join(r.root, "a.txt"), "edited\n");
    // A hold another live process took: this test's parent.
    await claimCheckoutRun(path.join(r.root, ".git"), async () => null, process.ppid);
    await bothRefuse(r, { cwd: r.root }, ["--checkout"], `Another cast flow run --checkout (pid ${process.ppid}) is starting a pass`);
  });
});

describe("cast flow run --dry-run when nothing refuses", () => {
  test("a clean worktree of the caller's own is named as what a start detaches, and stays on its branch", async () => {
    const r = repo();
    const author = path.join(mkdtemp(), "author");
    git(r.root, "worktree", "add", "-q", author, "feature");
    fs.utimesSync(path.join(author, "a.txt"), new Date(), new Date(Date.now() - 3_600_000));
    const before = state(r.root, r.origin);
    const dry = await run({ cwd: author }, "--branch", "feature", "--dry-run");
    expect({ code: dry.code, err: dry.err }).toEqual({ code: null, err: "" });
    expect(dry.out).toContain(`a start would detach your worktree ${author} from feature`);
    expect(dry.out).toContain("not checked, since only a start can tell:");
    expect(state(r.root, r.origin)).toBe(before);
  });

  test("an earlier run's worktree on no branch, at a commit of the branch or one origin's branch held, is named as released", async () => {
    const r = repo();
    const tree = runTree(r.root, "ship-now-ct-7");
    git(tree, "switch", "-q", "--detach");
    const goes = async () => {
      const before = state(r.root, r.origin);
      const dry = await run({ cwd: r.root, tasks: { "ct-7": { short_id: "ct-7" } } }, "--task", "ct-7", "--branch", "feature", "--dry-run");
      expect({ code: dry.code, err: dry.err }).toEqual({ code: null, err: "" });
      expect(dry.out).toContain(`release the earlier run's worktree ${tree}, which is on no branch and holds nothing of its own`);
      expect(state(r.root, r.origin)).toBe(before);
    };
    await goes();
    // The branch rewritten and pushed since: the tree's commit is only one origin once held.
    git(r.root, "push", "-q", "origin", "feature");
    git(r.root, "switch", "-q", "feature");
    git(r.root, "commit", "-q", "--amend", "-m", "rewritten");
    git(r.root, "push", "-q", "--force", "origin", "feature");
    git(r.root, "switch", "-q", "main");
    await goes();
  });

  test("a worktree whose directory is gone holds nothing, and is not pruned", async () => {
    const r = repo();
    const gone = path.join(mkdtemp(), "gone");
    git(r.root, "worktree", "add", "-q", gone, "feature");
    fs.rmSync(gone, { recursive: true });
    const before = state(r.root, r.origin);
    expect((await run({ cwd: r.root }, "--branch", "feature", "--dry-run")).code).toBeNull();
    expect(state(r.root, r.origin)).toBe(before);
  });

  test("a copy of the branch still at main, whose commits are on origin, starts from origin's", async () => {
    const r = repo();
    git(r.root, "push", "-q", "origin", "feature:theirs");
    git(r.root, "branch", "theirs", "main");
    const dry = await run({ cwd: r.root }, "--branch", "theirs", "--dry-run");
    expect({ code: dry.code, err: dry.err }).toEqual({ code: null, err: "" });
  });

  test("a branch only origin has is found there, and not brought here", async () => {
    const r = repo();
    git(r.root, "push", "-q", "origin", "feature:theirs");
    git(r.root, "update-ref", "-d", "refs/remotes/origin/theirs");
    const before = state(r.root, r.origin);
    expect((await run({ cwd: r.root }, "--branch", "theirs", "--dry-run")).code).toBeNull();
    expect(state(r.root, r.origin)).toBe(before);
  });
});

describe("pushRefusalOf: a placed run's push, asked without pushing", () => {
  test("says what the push says when origin holds commits this copy lacks, and nothing when the push would go", async () => {
    const r = repo();
    git(r.root, "push", "-q", "origin", "feature");
    git(r.root, "switch", "-q", "feature");
    git(r.root, "commit", "-q", "--allow-empty", "-m", "ours");
    git(r.root, "switch", "-q", "main");
    expect(await pushRefusalOf(r.root, "feature", null)).toBeNull();
    // Deleted on origin and rewritten here, with the old tip still remembered: the push makes it afresh.
    const gone = repo();
    git(gone.root, "push", "-q", "origin", "feature");
    git(gone.origin, "update-ref", "-d", "refs/heads/feature");
    git(gone.root, "switch", "-q", "feature");
    git(gone.root, "commit", "-q", "--amend", "-m", "rewritten");
    expect(await pushRefusalOf(gone.root, "feature", null)).toBeNull();
    // A teammate's commit on origin, never fetched here.
    const theirs = path.join(mkdtemp(), "theirs");
    git(r.root, "clone", "-q", "-b", "feature", r.origin, theirs);
    git(theirs, "commit", "-q", "--allow-empty", "-m", "theirs");
    git(theirs, "push", "-q", "origin", "feature");
    const before = state(r.root, r.origin);
    const refusal = await pushRefusalOf(r.root, "feature", null);
    expect(state(r.root, r.origin)).toBe(before);
    expect(refusal).toContain("origin's feature has commits this copy lacks");
    expect(pushChangeBranch(r.root, { source: "branch", branch: "feature" })).toBe(refusal);
  });
});

// ct-117714: a run placed on another machine is the server's to refuse, so the start asks it, dry or real alike
// (flowCommand.ts asks checkFlowStart for both).
describe("a run placed on another machine", () => {
  const start = (r: { root: string }, answer: unknown, asked: Array<[string, any]> = []) => checkFlowStart({
    top: r.root, branch: "feature", placedOn: { device_id: "box-id", name: "Linux B" },
    graph: parseWorkflowSource(fs.readFileSync(path.join(r.root, ".codecast", "flows", "ship-now.cast"), "utf-8"), r.root),
  }, { cliPost: async (route, body) => { asked.push([route, body]); return route === "/cli/workflow-runs/placement" ? answer : { runs: [] }; } });

  test("refuses in the server's words, having asked it by the machine, the origin and the agents the flow starts", async () => {
    const r = repo();
    const asked: Array<[string, any]> = [];
    await expect(start(r, { refusal: "Linux B reports no checkout of github.com/a/b" }, asked)).rejects.toThrow("The run cannot start on Linux B: Linux B reports no checkout of github.com/a/b");
    const [, body] = asked.find(([route]) => route === "/cli/workflow-runs/placement")!;
    expect(body).toMatchObject({ place_device: "box-id", place_origin: r.origin, workflow_name: "ship_now" });
    expect(body.nodes.some((n: any) => n.type === "agent" || n.type === "prompt")).toBe(true);
  });

  test("goes on when the server would place it", async () => {
    expect((await start(repo(), { project_path: "/src/b" })).unchecked.join()).toContain("Linux B's own checkout");
  });
});

// Codecast picks the machine with the graph the run starts on: a machine that lacks one of its agents is no place for
// it, and the run then stays where it was started (runDeviceFor).
test("the question whether any machine can take a run names the agents its graph starts", async () => {
  const r = repo();
  const graph = parseWorkflowSource(fs.readFileSync(path.join(r.root, ".codecast", "flows", "ship-now.cast"), "utf-8"), r.root);
  const lands = { ...graph, takes: ["branch"], kind: "line" } as typeof graph;
  const asked: any[] = [];
  const cliPost = async (_route: string, body: any) => { asked.push(body); return { refusal: "no machine" }; };
  expect(await askAnywhere(lands, r.root, "github.com/a/b", { cliPost })).toEqual({ refusal: "no machine" });
  expect(asked[0]).toMatchObject({ place_device: "any", place_origin: "github.com/a/b" });
  expect(asked[0].nodes.some((n: any) => n.type === "agent" || n.type === "prompt")).toBe(true);
  expect(await askAnywhere({ ...graph, takes: [], kind: undefined, shipped: undefined } as typeof graph, r.root, "github.com/a/b", { cliPost })).toBeNull();
  expect(asked).toHaveLength(1);
});
