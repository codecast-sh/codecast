import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { listWatchers, statePath, watchDir, writeWatchState } from "../check.js";
import { readState, writeState } from "../workspace/contract.js";
import { parseWorkflowSource } from "./parser.js";
import { lineRunDir, runWorkflow, type WorkflowRunOutcome } from "./runner.js";
import { releaseEndedRunTree, restoreRunTree, restoreRunWorktree, stopRunBrowser, usesRunTree } from "./runWorktree.js";

// Real git: what matters is git's own refusal to check out a branch whose
// removed worktree it still lists, and that the branch's commits come back.
let repoRoot: string;
let savedDir: string | undefined;
const NAME = "agentwatch-ct-1";
const BRANCH = `codecast/${NAME}`;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tree = () => path.join(repoRoot, ".codecast", "worktrees", NAME);

// Every test's hooks run on that test's timeout, and beforeEach alone spawns nine git processes. On a loaded machine
// (load 80 on 16 cores) that outlasts bun's 5s default for a test that sets none, and bun kills the hook's `git commit`.
setDefaultTimeout(60_000);

beforeEach(() => {
  repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "run-wt-")));
  savedDir = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = path.join(repoRoot, "host-state");
  git(repoRoot, "init", "-q", "-b", "main");
  git(repoRoot, "config", "user.email", "t@t.t");
  git(repoRoot, "config", "user.name", "t");
  fs.mkdirSync(path.join(repoRoot, "server"));
  fs.writeFileSync(path.join(repoRoot, "server", "app.ts"), "export const v = 1;\n");
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-qm", "init");
  // The run built its change on its branch in its own worktree, then waited at its card.
  git(repoRoot, "worktree", "add", "-q", "-b", BRANCH, tree());
  fs.writeFileSync(path.join(tree(), "server", "app.ts"), "export const v = 2;\n");
  git(tree(), "commit", "-qam", "the built change");
});

afterEach(() => {
  try { git(repoRoot, "worktree", "prune"); } catch {}
  fs.rmSync(repoRoot, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = savedDir;
});

describe("a resumed run's worktree", () => {
  test("removed by hand while the run waited, it comes back on the run's branch with the built change", async () => {
    const built = git(repoRoot, "rev-parse", BRANCH);
    fs.rmSync(tree(), { recursive: true, force: true });
    expect(await restoreRunWorktree(path.join(repoRoot, "server"), NAME, BRANCH)).toBe("restored");
    expect(git(tree(), "rev-parse", "HEAD")).toBe(built);
    expect(git(tree(), "rev-parse", "--abbrev-ref", "HEAD")).toBe(BRANCH);
    expect(fs.readFileSync(path.join(tree(), "server", "app.ts"), "utf8")).toBe("export const v = 2;\n");
    expect(await restoreRunWorktree(repoRoot, NAME, BRANCH)).toBe("present");
  });

  // ct-68695: `cast land prune` read the tree of a run waiting 8 days at the Eval wallet as stale, freed its branch
  // name and kept the head under refs/codecast/land-archive/; Eval then failed on "Workspace not found".
  test("pruned with its branch, it comes back from the land archive ref on the run's branch", async () => {
    const built = git(repoRoot, "rev-parse", BRANCH);
    git(repoRoot, "update-ref", `refs/codecast/land-archive/${BRANCH}`, built);
    git(repoRoot, "worktree", "remove", "--force", tree());
    git(repoRoot, "branch", "-D", BRANCH);
    expect(await restoreRunWorktree(repoRoot, NAME, BRANCH)).toBe("restored");
    expect(git(tree(), "rev-parse", "HEAD")).toBe(built);
    expect(git(tree(), "rev-parse", "--abbrev-ref", "HEAD")).toBe(BRANCH);
  });

  // Union ct-104207: killed `git worktree add`s left folders with no .git link under .codecast/worktrees, and git run
  // in one reset the line host's main checkout. Such a folder is no worktree to put a run back in.
  test("a folder left without its .git link is refused, never taken for the run's worktree", async () => {
    git(repoRoot, "worktree", "remove", "--force", tree());
    fs.mkdirSync(path.join(tree(), "server"), { recursive: true });
    await expect(restoreRunWorktree(repoRoot, NAME, BRANCH)).rejects.toThrow("half-made worktree");
  });

  test("with neither the branch nor an archive of it, there is nothing to put back", async () => {
    git(repoRoot, "worktree", "remove", "--force", tree());
    git(repoRoot, "branch", "-D", BRANCH);
    expect(await restoreRunWorktree(repoRoot, NAME, BRANCH)).toBe("no_branch");
  });

  // Union ct-111141: its tree was released when a newer run of the change took its branch; resumed three minutes later,
  // its Push station failed "Workspace not found". The branch is the newer run's now, and the old run says so.
  test("with its branch checked out by a newer run's worktree, it is not put back and the run is told why", async () => {
    git(repoRoot, "worktree", "remove", "--force", tree());
    const newer = path.join(repoRoot, ".codecast", "worktrees", "change-ct-2");
    git(repoRoot, "worktree", "add", "-q", newer, BRANCH);
    expect(await restoreRunWorktree(repoRoot, NAME, BRANCH)).toBe("taken");
    expect(fs.existsSync(tree())).toBe(false);
    const why = await restoreRunTree(repoRoot, { worktree: NAME, branch: BRANCH });
    expect(why).toContain(`its branch ${BRANCH} is checked out in change-ct-2`);
    expect(why).toContain("that run carries the change");
    git(repoRoot, "worktree", "remove", "--force", newer);
    expect(await restoreRunTree(repoRoot, { worktree: NAME, branch: BRANCH })).toBeNull();
    expect(fs.existsSync(tree())).toBe(true);
  });

  describe("whose setup failed on a machine that keeps every tree", () => {
    const install = (command: string) => fs.writeFileSync(path.join(repoRoot, ".codecast", "workspace.toml"), `[setup]\ninstall = ["echo tried >> .codecast/tries; ${command}"]\n`);
    const tries = () => fs.readFileSync(path.join(tree(), ".codecast", "tries"), "utf8").split("\n").length - 1;
    const restore = () => restoreRunWorktree(repoRoot, NAME, BRANCH, { noPorts: true });
    const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
      const error = console.error;
      console.error = () => {};
      try { return await run(); } finally { console.error = error; }
    };
    beforeEach(() => {
      git(repoRoot, "worktree", "remove", "--force", tree());
      fs.mkdirSync(process.env.CODECAST_DIR!, { recursive: true });
      fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "host-trees.json"), JSON.stringify({ hold: { host: "kept for now" } }));
      install("exit 9");
    });

    test("a retry runs the setup in the same tree, and what somebody left there stays", async () => {
      const built = git(repoRoot, "rev-parse", BRANCH);
      await quiet(async () => { await expect(restore()).rejects.toThrow(/exit 9|code 9|status 9/); });
      expect(readState(repoRoot, NAME)?.state).toBe("broken");
      fs.writeFileSync(path.join(tree(), "left.txt"), "mine\n");
      // A second failure is no tree to work in either.
      await quiet(async () => { await expect(restore()).rejects.toThrow(/exit 9|code 9|status 9/); });
      expect(tries()).toBe(2);
      install("true");
      // The first attempt had git make the tree, so this one finds it: its setup runs again, and it is no copy made here.
      expect(await restore()).toBe("present");
      expect(tries()).toBe(3);
      expect(readState(repoRoot, NAME)?.state).toBe("ready");
      expect(fs.readFileSync(path.join(tree(), "left.txt"), "utf8")).toBe("mine\n");
      expect(git(tree(), "rev-parse", "HEAD")).toBe(built);
      expect(await restore()).toBe("present");
      expect(tries()).toBe(3);
    });

    test("the run is told the setup did not finish, rather than let its station work in the tree", async () => {
      for (let n = 1; n <= 2; n++) {
        expect(await quiet(() => restoreRunTree(repoRoot, { worktree: NAME, branch: BRANCH }))).toContain(`the setup of this run's worktree ${NAME} did not finish: `);
        expect(tries()).toBe(n);
      }
      install("true");
      expect(await restoreRunTree(repoRoot, { worktree: NAME, branch: BRANCH })).toBeNull();
    });

    test("a tree whose setup finished and whose check failed is used as it stands", async () => {
      install("true");
      expect(await restore()).toBe("restored");
      const ready = readState(repoRoot, NAME)!;
      writeState(repoRoot, { ...ready, state: "broken", contract: { ok: false, checks: [] } });
      expect(await restore()).toBe("present");
      expect(tries()).toBe(1);
    });
  });

  test("a run resumed past its card finds the checkout at its next station", async () => {
    const graph = parseWorkflowSource(`digraph line {
      start [shape=Mdiamond]
      build [label="Build", backend=session, agent=claude, prompt="build it", isolated=true]
      decide [label="Decide", shape=hexagon, asker=build]
      ship [shape=parallelogram, script="mkdir -p $run_dir && git -C \\"$(git rev-parse --show-toplevel)/.codecast/worktrees/$worktree\\" log -1 --format=%s > $run_dir/shipped.txt"]
      exit [shape=Msquare]
      start -> build -> decide
      decide -> ship [label="[S] Ship"]
      ship -> exit
    }`);
    // The run's worktree is named for its graph and task: line-ct-9.
    const name = "line-ct-9";
    git(repoRoot, "worktree", "add", "-q", "-b", `codecast/${name}`, path.join(repoRoot, ".codecast", "worktrees", name));
    git(path.join(repoRoot, ".codecast", "worktrees", name), "commit", "-q", "--allow-empty", "-m", "the approved change");
    fs.rmSync(path.join(repoRoot, ".codecast", "worktrees", name), { recursive: true, force: true });
    const fetched = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;
    const log = console.log;
    console.log = () => {};
    try {
      const done = (node_id: string, completed_at: number) => ({ node_id, status: "completed", completed_at });
      const outcome = await runWorkflow(graph, {
        cwd: repoRoot, runId: "run-1", runSession: "conv_run", taskId: "ct-9", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1,
        resume: { status: "running", current_node_id: "ship", node_statuses: [done("start", 1), done("build", 2), done("decide", 3)] },
      } as any);
      expect(outcome).toBe("completed");
    } finally {
      globalThis.fetch = fetched;
      console.log = log;
    }
    expect(fs.readFileSync(path.join(lineRunDir(repoRoot, name), "shipped.txt"), "utf8").trim()).toBe("the approved change");
  });

  // ct-98941: a station that starts its workspace's Chrome (`cast ws browser`) leaves none running for the
  // stations after it, so a run parked at a gate, on CI or at Go live holds no browser.
  test("a browser a station starts is stopped when that station ends, and none is left when the run ends", async () => {
    const name = "line-ct-9";
    fs.mkdirSync(path.join(repoRoot, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, ".codecast", "workspace.toml"), "[browser]\nenabled = true\n\n[browser.cdp_port]\nbase = 38900\nrange = 100\n");
    git(repoRoot, "add", ".");
    git(repoRoot, "commit", "-qm", "manifest");
    const { acquireWorkspace } = await import("../workspace/lifecycle.js");
    await acquireWorkspace(repoRoot, name, { branch: `codecast/${name}`, skipSetup: true, skipHooks: true, skipPool: true });
    // A stand-in Chrome: binds its CDP port and sleeps.
    const fake = path.join(repoRoot, "fake-chrome");
    fs.writeFileSync(fake, `#!${process.execPath}\nconst port = Number(process.argv.find((a) => a.startsWith("--remote-debugging-port="))!.split("=")[1]);\nBun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });\nsetInterval(() => {}, 1 << 30);\n`, { mode: 0o755 });
    // What `cast ws browser <name>` does, run by the station itself.
    const starter = path.join(repoRoot, "start-browser.ts");
    fs.writeFileSync(starter, `import { startWorkspaceBrowser } from ${JSON.stringify(path.join(import.meta.dir, "..", "workspace", "lifecycle.ts"))};\nconst c = await startWorkspaceBrowser(process.argv[2], process.argv[3]);\nawait Bun.write(process.argv[4], String(c.pid));\nprocess.exit(0);\n`);
    const graph = parseWorkflowSource(`digraph line {
      start [shape=Mdiamond]
      build [label="Build", backend=session, agent=claude, prompt="build it", isolated=true]
      browse [shape=parallelogram, script="mkdir -p $run_dir && ${process.execPath} ${starter} ${repoRoot} $worktree $run_dir/pid"]
      after [shape=parallelogram, script="kill -0 $(cat $run_dir/pid) 2>/dev/null && echo alive > $run_dir/after.txt || echo gone > $run_dir/after.txt"]
      exit [shape=Msquare]
      start -> build -> browse -> after -> exit
    }`);
    const savedChromium = process.env.CODECAST_CHROMIUM;
    process.env.CODECAST_CHROMIUM = fake;
    const fetched = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;
    const log = console.log;
    console.log = () => {};
    try {
      const done = (node_id: string, completed_at: number) => ({ node_id, status: "completed", completed_at });
      const outcome = await runWorkflow(graph, {
        cwd: repoRoot, runId: "run-1", runSession: "conv_run", taskId: "ct-9", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1,
        resume: { status: "running", current_node_id: "browse", node_statuses: [done("start", 1), done("build", 2)] },
      } as any);
      expect(outcome).toBe("completed");
    } finally {
      globalThis.fetch = fetched;
      console.log = log;
      if (savedChromium === undefined) delete process.env.CODECAST_CHROMIUM; else process.env.CODECAST_CHROMIUM = savedChromium;
    }
    const pid = Number(fs.readFileSync(path.join(lineRunDir(repoRoot, name), "pid"), "utf8"));
    expect(pid).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(lineRunDir(repoRoot, name), "after.txt"), "utf8").trim()).toBe("gone");
    const { readState } = await import("../workspace/contract.js");
    expect(readState(repoRoot, name)?.chrome).toBeUndefined();
    expect(readState(repoRoot, name)?.env.CDP_PORT).toBeUndefined();
  });

  test("a run whose worktree has no browser stops nothing", async () => {
    expect(await stopRunBrowser(repoRoot, { worktree: NAME })).toBe(false);
    expect(await stopRunBrowser(repoRoot, {})).toBe(false);
    expect(await stopRunBrowser(os.tmpdir(), { worktree: NAME })).toBe(false);
  });

  // Nov 20 and Nov 23: every line run built its tree at Start, and the 300+ runs waiting at Queue for 4 build places
  // filled the Acme line hosts' disks. A run now starts with its branch alone (lineTrialBranch.ts freshRunBranch).
  // Shaped like Acme's onefix: Problem and Harm are scripts, Triage a session in the checkout, Queue a long wait, and
  // Build the one isolated station. A probe records, without naming $worktree, whether the run's tree exists.
  const RUN = "line-ct-9";
  const probe = (at: string) => `mkdir -p $run_dir && { test -d "$(git rev-parse --show-toplevel)/.codecast/worktrees/${RUN}" && echo tree || echo none; } > $run_dir/${at}.txt`;
  const seen = (at: string) => fs.readFileSync(path.join(lineRunDir(repoRoot, RUN), `${at}.txt`), "utf8").trim();
  const runTree = () => path.join(repoRoot, ".codecast", "worktrees", RUN);
  // Each isolated hand the run asked for, and whether its tree was there when it asked.
  let isolatedSpawns: boolean[] = [];
  const runQuietly = async (graph: ReturnType<typeof parseWorkflowSource>, extra: Record<string, unknown> = {}) => {
    const fetched = globalThis.fetch;
    isolatedSpawns = [];
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      if (typeof init?.body === "string" && JSON.parse(init.body).worktree_name === RUN) isolatedSpawns.push(fs.existsSync(runTree()));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    const log = console.log;
    console.log = () => {};
    try {
      return await runWorkflow(graph, { cwd: repoRoot, runId: "run-1", runSession: "conv_run", taskId: "ct-9", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1, ...extra } as any);
    } finally {
      globalThis.fetch = fetched;
      console.log = log;
    }
  };
  const done = (node_id: string, completed_at: number) => ({ node_id, status: "completed", completed_at });

  test("a run that starts with its branch alone has no tree until its first isolated station, which makes it on that branch", async () => {
    const graph = parseWorkflowSource(`digraph line {
      start [shape=Mdiamond]
      bind [shape=parallelogram, script="${probe("bind").replace(/"/g, '\\"')}"]
      triage [label="Triage", backend=session, agent=claude, prompt="is it real"]
      harm [shape=parallelogram, script="${probe("harm").replace(/"/g, '\\"')}"]
      queue [shape=parallelogram, script="${probe("queue").replace(/"/g, '\\"')}"]
      build [label="Build", backend=session, agent=claude, prompt="build it", isolated=true]
      built [shape=parallelogram, script="mkdir -p $run_dir && t=$(git rev-parse --show-toplevel)/.codecast/worktrees/${RUN} && git -C $t rev-parse --abbrev-ref HEAD > $run_dir/built.txt && git -C $t rev-parse HEAD >> $run_dir/built.txt"]
      exit [shape=Msquare]
      start -> bind -> triage -> harm -> queue -> build -> built -> exit
    }`);
    const started = git(repoRoot, "rev-parse", "HEAD");
    git(repoRoot, "branch", "--no-track", `codecast/${RUN}`, started);
    // The checkout moves on while the run waits, so a tree cut from its HEAD would be the wrong one.
    git(repoRoot, "commit", "-q", "--allow-empty", "-m", "later on main");
    expect(await runQuietly(graph)).toBe("completed");
    expect([seen("bind"), seen("harm"), seen("queue")]).toEqual(["none", "none", "none"]);
    expect(isolatedSpawns).toEqual([true]);
    expect(seen("built").split("\n")).toEqual([`codecast/${RUN}`, started]);
  });

  test("after a sweep removed the tree, a station that does not use it leaves it gone, and one naming $worktree gets it back", async () => {
    const graph = parseWorkflowSource(`digraph line {
      start [shape=Mdiamond]
      build [label="Build", backend=session, agent=claude, prompt="build it", isolated=true]
      sweep [shape=parallelogram, script="git worktree remove --force \\"$(git rev-parse --show-toplevel)/.codecast/worktrees/${RUN}\\" && ${probe("swept").replace(/"/g, '\\"')}"]
      push [shape=parallelogram, script="mkdir -p $run_dir && git -C \\"$(git rev-parse --show-toplevel)/.codecast/worktrees/\${worktree}\\" rev-parse --abbrev-ref HEAD > $run_dir/push.txt"]
      exit [shape=Msquare]
      wait [shape=parallelogram, script="${probe("wait").replace(/"/g, '\\"')}"]
      start -> build -> sweep -> wait -> push -> exit
    }`);
    git(repoRoot, "branch", "--no-track", `codecast/${RUN}`, "HEAD");
    expect(await runQuietly(graph)).toBe("completed");
    expect(seen("swept")).toBe("none");
    expect(seen("wait")).toBe("none");
    expect(seen("push")).toBe(`codecast/${RUN}`);
  });

  test("a resume at a station that uses the tree puts it back; a resume at one that does not leaves it gone", async () => {
    const graph = parseWorkflowSource(`digraph line {
      start [shape=Mdiamond]
      build [label="Build", backend=session, agent=claude, prompt="build it", isolated=true]
      deploy [shape=parallelogram, script="${probe("deploy").replace(/"/g, '\\"')}"]
      exit [shape=Msquare]
      start -> build -> deploy -> exit
    }`);
    git(repoRoot, "branch", "--no-track", `codecast/${RUN}`, "HEAD");
    const at = (node: string, completed: string[]) => runQuietly(graph, {
      resume: { status: "running", current_node_id: node, node_statuses: completed.map((id, i) => done(id, i + 1)) },
    });
    expect(await at("deploy", ["start", "build"])).toBe("completed");
    expect(seen("deploy")).toBe("none");
    expect(fs.existsSync(runTree())).toBe(false);
    expect(await at("build", ["start"])).toBe("completed");
    expect(seen("deploy")).toBe("tree");
  });

  test("a resume whose tree's setup does not finish runs none of its refreshed commands there, and stops at the station that uses it", async () => {
    const graph = parseWorkflowSource(`digraph line {
      start [shape=Mdiamond]
      inside [shape=parallelogram, refresh=true, script="mkdir -p $run_dir && echo $worktree > $run_dir/inside.txt"]
      beside [shape=parallelogram, refresh=true, script="mkdir -p $run_dir && echo ran > $run_dir/beside.txt"]
      push [shape=parallelogram, script="echo $worktree > $run_dir/push.txt"]
      exit [shape=Msquare]
      build [label="Build", backend=session, agent=claude, prompt="build it", isolated=true]
      start -> build -> inside -> beside -> push -> exit
    }`);
    git(repoRoot, "branch", "--no-track", `codecast/${RUN}`, "HEAD");
    fs.mkdirSync(process.env.CODECAST_DIR!, { recursive: true });
    fs.writeFileSync(path.join(process.env.CODECAST_DIR!, "host-trees.json"), JSON.stringify({ hold: { host: "kept for now" } }));
    fs.mkdirSync(path.join(repoRoot, ".codecast"), { recursive: true });
    const install = (command: string) => fs.writeFileSync(path.join(repoRoot, ".codecast", "workspace.toml"), `[setup]\ninstall = ["${command}"]\n`);
    const left = (name: string) => fs.existsSync(path.join(lineRunDir(repoRoot, RUN), `${name}.txt`));
    const resume = () => runQuietly(graph, { resume: { status: "running", current_node_id: "push", node_statuses: ["start", "build", "inside", "beside"].map((id, i) => done(id, i + 1)) } });
    install("exit 9");
    const error = console.error;
    console.error = () => {};
    try { expect(await resume()).toBe("failed"); } finally { console.error = error; }
    expect(["inside", "beside", "push"].map(left)).toEqual([false, true, false]);
    install("true");
    expect(await resume()).toBe("completed");
    expect(["inside", "beside", "push"].map(left)).toEqual([true, true, true]);
  });

  test("only stations that work in the run's tree use it: isolated, the subject's, a script or prompt naming $worktree, a fan-out to one", () => {
    const graph = parseWorkflowSource(`digraph onefix {
      start [shape=Mdiamond]
      bind [shape=parallelogram, script="bun nodes.ts problem --task $task_id"]
      triage [backend=session, agent=claude, prompt="Work only in your own worktree and branch."]
      queue [shape=parallelogram, script="bun nodes.ts queue --task $task_id --cap 4"]
      build [backend=session, agent=claude, isolated=true, prompt="build it"]
      critique [shape=component]
      c_reach [backend=session, agent=claude, prompt="git -C \\"$(cast ws path $worktree)\\" diff origin/main...HEAD"]
      c_intent [backend=session, agent=claude, prompt="read the card"]
      critique_done [shape=tripleoctagon]
      gate [shape=parallelogram, script="bun guard.ts gate --worktree \\"$(cast ws path \${worktree})\\""]
      other [shape=parallelogram, script="echo $worktree_path"]
      decide [shape=hexagon, prompt="$build.json.question"]
      fix [label="Fix", backend=subject, prompt="fix what the check found"]
      exit [shape=Msquare]
      start -> bind -> triage -> queue -> build -> critique
      critique -> c_reach -> critique_done
      critique -> c_intent -> critique_done
      critique_done -> gate -> other -> decide -> fix -> exit
    }`);
    const using = [...graph.nodes.values()].filter((n) => usesRunTree(n, graph)).map((n) => n.id).sort();
    expect(using).toEqual(["build", "c_reach", "critique", "fix", "gate"]);
  });

  test("with no branch left there is nothing to put back, and no checkout is made from main", async () => {
    fs.rmSync(tree(), { recursive: true, force: true });
    git(repoRoot, "worktree", "prune");
    git(repoRoot, "branch", "-D", BRANCH);
    expect(await restoreRunWorktree(repoRoot, NAME, BRANCH)).toBe("no_branch");
    expect(fs.existsSync(tree())).toBe(false);
  });
});

describe("a run's end", () => {
  const quiet = async (fn: () => Promise<void>) => { const log = console.log; console.log = () => {}; try { await fn(); } finally { console.log = log; } };
  function withOrigin(): void {
    const origin = path.join(repoRoot, "host-state", "origin.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    git(repoRoot, "remote", "add", "origin", origin);
    git(repoRoot, "push", "-q", "origin", "main");
    git(repoRoot, "fetch", "-q", "origin");
    git(repoRoot, "remote", "set-head", "origin", "main");
  }

  test("releases the run's tree once main holds its change, and keeps the branch", async () => {
    withOrigin();
    git(repoRoot, "push", "-q", "origin", `${BRANCH}:main`); // the run landed its change
    await quiet(() => releaseEndedRunTree(repoRoot, { worktree: NAME }));
    expect(fs.existsSync(tree())).toBe(false);
    expect(git(repoRoot, "worktree", "list")).not.toContain(NAME);
    expect(git(repoRoot, "branch", "--list", BRANCH)).toContain(BRANCH);
  }, 60_000); // lsof alone takes seconds on a loaded machine

  test("keeps a frozen change's tree as it is: its branch is the snapshot the run checked", async () => {
    withOrigin();
    const runDir = path.join(repoRoot, "host-state", "run");
    fs.mkdirSync(runDir, { recursive: true });
    const tip = git(repoRoot, "rev-parse", BRANCH);
    fs.writeFileSync(path.join(runDir, "change.json"), JSON.stringify({ worktree: NAME, branch: BRANCH, tip }));
    fs.writeFileSync(path.join(tree(), "server", "app.ts"), "export const v = 3;\n");
    await quiet(() => releaseEndedRunTree(repoRoot, { worktree: NAME, branch: BRANCH, run_dir: runDir }));
    expect(git(repoRoot, "rev-parse", BRANCH)).toBe(tip);
    expect(git(tree(), "status", "--porcelain")).toBe("M server/app.ts");
  }, 60_000);

  test("keeps a tree that is off its run's branch while it holds work main lacks, and commits nothing", async () => {
    withOrigin();
    git(tree(), "switch", "-q", "-c", "feature/elsewhere");
    fs.writeFileSync(path.join(tree(), "server", "app.ts"), "export const v = 3;\n");
    const tips = git(repoRoot, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/");
    await quiet(() => releaseEndedRunTree(repoRoot, { worktree: NAME }));
    expect(fs.readFileSync(path.join(tree(), "server", "app.ts"), "utf8")).toBe("export const v = 3;\n");
    expect(git(tree(), "status", "--porcelain")).toBe("M server/app.ts");
    expect(git(repoRoot, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/")).toBe(tips);
  }, 60_000);
});

// ct-99146: on Nov 22 the trees of a day's codecast_fix runs that ended without landing held all 40 port slots of a
// line host, each kept for its uncommitted work, and every run after them failed with "no free port".
describe("a run that ends without landing", () => {
  const FIX = "codecast-fix-ct-7";
  const fixTree = () => path.join(repoRoot, ".codecast", "worktrees", FIX);
  const OPTS = { skipSetup: true, skipHooks: true };
  const graphOf = (body: string) => parseWorkflowSource(`digraph codecast_fix {
    start [shape=Mdiamond]
    build [label="Build", backend=session, agent=claude, prompt="build it", isolated=true]
    leave [shape=parallelogram, script="cd \\"$(git rev-parse --show-toplevel)/.codecast/worktrees/$worktree\\" && printf 'export const v = 3;\\n' > server/app.ts && printf 'half a note\\n' > NOTES.md"]
    exit [shape=Msquare]
    ${body}
  }`);
  const done = (node_id: string, completed_at: number) => ({ node_id, status: "completed", completed_at });
  // `answer` is what the server says to each request; by default every report is taken.
  async function drive(graph: ReturnType<typeof parseWorkflowSource>, opts: Record<string, unknown>, answer: (route: string, body: any) => unknown = () => ({ ok: true })) {
    const fetched = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => new Response(JSON.stringify(answer(String(url).replace(/^https?:\/\/[^/]+/, ""), JSON.parse(init?.body || "{}"))), { status: 200 })) as unknown as typeof fetch;
    const log = console.log;
    console.log = () => {};
    try {
      return await runWorkflow(graph, { cwd: repoRoot, runId: "run-7", runSession: "conv_run", taskId: "ct-7", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1, ...opts } as any);
    } finally {
      globalThis.fetch = fetched;
      console.log = log;
    }
  }

  beforeEach(async () => {
    // One port in the host's range, so a tree that keeps its slot leaves none for the next run.
    fs.mkdirSync(path.join(repoRoot, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, ".codecast", "workspace.toml"), "[ports.web]\nbase = 47391\nrange = 1\n");
    // As codecast's own checkout has it: a workspace's setup logs and state are not work.
    fs.writeFileSync(path.join(repoRoot, ".gitignore"), ".codecast/*\n!.codecast/workspace.toml\n");
    git(repoRoot, "add", ".gitignore", ".codecast/workspace.toml");
    git(repoRoot, "commit", "-qm", "manifest");
    const { acquireWorkspace } = await import("../workspace/lifecycle.js");
    await acquireWorkspace(repoRoot, FIX, { ...OPTS, skipPool: true });
    fs.writeFileSync(path.join(fixTree(), "server", "app.ts"), "export const v = 2;\n");
    git(fixTree(), "commit", "-qam", "the built change");
  });

  test("commits what its tree left uncommitted to its own branch, frees the tree and its port slot, and `cast ws acquire` puts the same content back", async () => {
    const { acquireWorkspace, releaseWorkspace } = await import("../workspace/lifecycle.js");
    const { readState } = await import("../workspace/contract.js");
    const main = git(repoRoot, "rev-parse", "main");
    expect(readState(repoRoot, FIX)?.ports.web).toBe(47391);
    // The run makes its change, leaves part of it uncommitted, and finishes at Exit without shipping.
    const outcome = await drive(graphOf("start -> build -> leave -> exit"), {
      resume: { status: "running", current_node_id: "leave", node_statuses: [done("start", 1), done("build", 2)] },
    });
    expect(outcome).toBe("completed");

    expect(fs.existsSync(fixTree())).toBe(false);
    expect(readState(repoRoot, FIX)).toBeNull();
    expect(git(repoRoot, "worktree", "list")).not.toContain(FIX);
    const branch = `codecast/${FIX}`;
    expect(git(repoRoot, "log", "-1", "--format=%s", branch)).toBe("Left uncommitted when the run on ct-7 ended (run run-7)");
    expect(git(repoRoot, "show", `${branch}:server/app.ts`)).toBe("export const v = 3;");
    expect(git(repoRoot, "show", `${branch}:NOTES.md`)).toBe("half a note");
    expect(git(repoRoot, "rev-parse", "main")).toBe(main);
    // Its port slot is free: another workspace takes the host's one port.
    const other = await acquireWorkspace(repoRoot, "another-run", { ...OPTS, skipPool: true });
    expect(other.workspace.ports.web).toBe(47391);
    await releaseWorkspace(repoRoot, "another-run");

    // `cast ws acquire codecast-fix-ct-7`: the tree comes back on the run's branch with what it held.
    const back = await acquireWorkspace(repoRoot, FIX, OPTS);
    expect(back.workspace.path).toBe(fixTree());
    expect(git(fixTree(), "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch);
    expect(git(fixTree(), "status", "--porcelain")).toBe("");
    expect(fs.readFileSync(path.join(fixTree(), "server", "app.ts"), "utf8")).toBe("export const v = 3;\n");
    expect(fs.readFileSync(path.join(fixTree(), "NOTES.md"), "utf8")).toBe("half a note\n");
  }, 90_000);

  // ct-101923: forty kept trees of unlanded change runs held every port slot of a laptop.
  test("a change run that ends unmerged keeps its tree for its work but holds no port", async () => {
    const { acquireWorkspace, releaseWorkspace } = await import("../workspace/lifecycle.js");
    const { readState } = await import("../workspace/contract.js");
    const runDir = lineRunDir(repoRoot, FIX);
    fs.mkdirSync(runDir, { recursive: true });
    const tip = git(repoRoot, "rev-parse", `codecast/${FIX}`);
    fs.writeFileSync(path.join(runDir, "change.json"), JSON.stringify({ worktree: FIX, branch: `codecast/${FIX}`, tip }));
    const log = console.log;
    console.log = () => {};
    try { await releaseEndedRunTree(repoRoot, { worktree: FIX, run_dir: runDir }); } finally { console.log = log; }
    expect(fs.existsSync(fixTree())).toBe(true);
    expect(readState(repoRoot, FIX)).toMatchObject({ noPorts: true, ports: {} });
    const other = await acquireWorkspace(repoRoot, "another-run", { ...OPTS, skipPool: true });
    expect(other.workspace.ports.web).toBe(47391);
    await releaseWorkspace(repoRoot, "another-run");
  }, 60_000);

  // The backfill: trees kept before their runs' ends freed their ports.
  test("an exhausted acquire's sweep frees the ports of an ended run's kept tree, never a live or a young one's", async () => {
    const { releaseEndedRunTreePorts } = await import("./runWorktree.js");
    const { readState } = await import("../workspace/contract.js");
    fs.mkdirSync(lineRunDir(repoRoot, FIX), { recursive: true });
    const later = Date.now() + 10 * 60_000;
    expect(await releaseEndedRunTreePorts(repoRoot, async () => null, later)).toEqual([]);
    expect(await releaseEndedRunTreePorts(repoRoot, async () => new Set(), Date.now())).toEqual([]);
    fs.mkdirSync(path.join(lineRunDir(repoRoot, FIX), "runs"), { recursive: true });
    fs.writeFileSync(path.join(lineRunDir(repoRoot, FIX), "runs", "run-live.json"), JSON.stringify({ context: { worktree: FIX } }));
    expect(await releaseEndedRunTreePorts(repoRoot, async () => new Set(["run-live"]), later)).toEqual([]);
    expect(readState(repoRoot, FIX)?.ports.web).toBe(47391);
    expect(await releaseEndedRunTreePorts(repoRoot, async () => new Set(), later)).toEqual([FIX]);
    expect(readState(repoRoot, FIX)).toMatchObject({ noPorts: true, ports: {} });
    expect(fs.existsSync(fixTree())).toBe(true);
  }, 60_000);

  test("a change run's tree put back mid-run takes no port", async () => {
    const { readState } = await import("../workspace/contract.js");
    fs.rmSync(fixTree(), { recursive: true, force: true });
    expect(await restoreRunWorktree(repoRoot, FIX, `codecast/${FIX}`, { noPorts: true })).toBe("restored");
    expect(readState(repoRoot, FIX)).toMatchObject({ noPorts: true, ports: {}, state: "ready" });
    expect(git(fixTree(), "log", "-1", "--format=%s")).toBe("the built change");
  }, 60_000);

  test("parked at its gate when its runner went away, its tree is released and the resume with the answer restores the same content", async () => {
    const graph = graphOf(`
      decide [label="Decide", shape=hexagon, asker=leave]
      ship [shape=parallelogram, script="mkdir -p $run_dir && cd \\"$(git rev-parse --show-toplevel)/.codecast/worktrees/$worktree\\" && cat server/app.ts NOTES.md > $run_dir/shipped.txt && git status --porcelain -uall > $run_dir/status.txt"]
      start -> build -> leave -> decide
      decide -> ship [label="[S] Ship"]
      ship -> exit`);
    // The runner goes away as the run reaches its gate (a fresh runner takes over, or it crashes): its end runs as any run's does.
    const left = () => fs.existsSync(path.join(fixTree(), "NOTES.md")) || !fs.existsSync(fixTree());
    await expect(drive(graph, {
      resume: { status: "running", current_node_id: "leave", node_statuses: [done("start", 1), done("build", 2)] },
      loadedFlowVersions: "v1",
      pinnedFlowVersions: async () => (left() ? "v2" : "v1"),
      continueFresh: async () => { throw new Error("the runner went away at the gate"); },
    })).rejects.toThrow("went away");
    expect(fs.existsSync(fixTree())).toBe(false);
    expect(git(repoRoot, "show", `codecast/${FIX}:NOTES.md`)).toBe("half a note");

    // The daemon resumes the paused run once its card is answered: the tree is back before the next station that uses it.
    const outcome = await drive(graph, {
      resume: { status: "running", current_node_id: "decide", gate_node_id: "decide", gate_response: "S", node_statuses: [done("start", 1), done("build", 2), done("leave", 3)] },
    });
    expect(outcome).toBe("completed");
    const runDir = lineRunDir(repoRoot, FIX);
    expect(fs.readFileSync(path.join(runDir, "shipped.txt"), "utf8")).toBe("export const v = 3;\nhalf a note\n");
    expect(fs.readFileSync(path.join(runDir, "status.txt"), "utf8")).toBe("");
  }, 90_000);
  // ct-115006: on Dec 20 a failed run's tree held 4 watchers (about 17 GB) and a run in review 6 more, each living out
  // its 45-minute idle exit, while other runs stopped at "Not checked here" for want of the typecheck budget.
  describe("stops the typecheck watchers rooted in its tree, on every way it ends", () => {
    const watchers: ChildProcess[] = [];
    afterEach(() => { for (const w of watchers.splice(0)) try { process.kill(-w.pid!, "SIGKILL"); } catch {} });
    // Named as a real watcher is (check.ts watcherIdentity), working where its tsconfig sits, as runWatcher's tsc does.
    async function watcherIn(root: string, project: string): Promise<ChildProcess> {
      fs.mkdirSync(path.join(root, "server"), { recursive: true });
      const w = spawn("perl", ["-e", `$0 = "codecast check-watch ${root} ${project} server/tsconfig.json"; sleep 120`], { cwd: path.join(root, "server"), detached: true, stdio: "ignore" });
      watchers.push(w);
      writeWatchState(watchDir(root, project), { pid: w.pid!, project, tsconfig: "server/tsconfig.json", root, startedAt: Date.now(), inProgress: false });
      return w;
    }
    const exited = (w: ChildProcess) => new Promise<boolean>((resolve) => {
      if (w.exitCode !== null || w.signalCode !== null) return resolve(true);
      const t = setTimeout(() => resolve(false), 5_000);
      w.once("exit", () => { clearTimeout(t); resolve(true); });
    });
    // A sibling whose name starts with the run's tree's: only a watcher inside the run's tree is the run's.
    const sibling = () => path.join(repoRoot, ".codecast", "worktrees", `${FIX}0`);
    const resume = { resume: { status: "running", current_node_id: "leave", node_statuses: [done("start", 1), done("build", 2)] } };
    const cases: Array<[string, string, WorkflowRunOutcome, (route: string, body: any) => unknown]> = [
      ["it completes (merged, or finished at Exit)", "start -> build -> leave -> exit", "completed", () => ({ ok: true })],
      ["a station fails", `fail [shape=parallelogram, script="exit 3"]
        start -> build -> leave -> fail
        fail -> exit [condition="outcome = success"]`, "failed", () => ({ ok: true })],
      ["a person cancels it on the server", "start -> build -> leave -> exit", "failed", (route, body) =>
        route === "/cli/workflow-runs/progress" && body.node_id === "leave" && body.node_status !== "running" ? { ended: { status: "failed", reason: "Cancelled by user" } } : { ok: true }],
    ];
    for (const [how, body, outcome, answer] of cases) {
      test(`when ${how}`, async () => {
        const own = [await watcherIn(fixTree(), "cli"), await watcherIn(path.join(fixTree(), "packages", "web"), "web")];
        const other = await watcherIn(sibling(), "cli");
        const error = console.error;
        console.error = () => {};
        try { expect(await drive(graphOf(body), resume, answer)).toBe(outcome); } finally { console.error = error; }
        for (const w of own) expect(await exited(w)).toBe(true);
        expect(fs.existsSync(statePath(watchDir(fixTree(), "cli")))).toBe(false);
        expect(fs.existsSync(statePath(watchDir(path.join(fixTree(), "packages", "web"), "web")))).toBe(false);
        expect(other.exitCode === null && other.signalCode === null).toBe(true);
        expect(listWatchers().map((w) => w.root)).toEqual([sibling()]);
      }, 90_000);
    }
  });
});
