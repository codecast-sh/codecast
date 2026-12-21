// line.cast's station scripts, run for real against a scratch repo; the
// template's structure is tested in templates.test.ts.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { proofSummary } from "@codecast/shared/contracts/changeCard";
import { conditionError, evalCondition, extractJsonOutput } from "./condition";
import { graphHash, parseWorkflowFile, parseWorkflowSource, validateWorkflow } from "./parser";
import { expandPromptVars, expandScriptVars, gatePayload, lineRunDir, parseGateEdgeLabel, runWorkflow } from "./runner";
import { lineCommandEnv, lineProfileVars, parseLineProfileText, resolveLineProfile } from "../lineProfile";
import { BUILTIN_WORKFLOW_TEMPLATES, LINE_TEMPLATE_FILES, inlineTemplateFiles, resolveWorkflowSource, withTemplateIncludes } from "./templates";
import { JUDGE_REVIEW_GRAPH } from "@codecast/shared/contracts/judgeReview";
import type { WorkflowGraph } from "./types";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
import { ACME_PROFILE } from "../test-helpers/acmeLineProfile";
isolateCodecastDirEachTest("cast-wf-state-");

const TEMPLATE_DIR = path.join(import.meta.dir, "templates");
const AGENT_NODES = ["ground", "plan", "analyze", "prove", "prove_line", "implement", "implement_line", "review", "card_write"];
const from = (graph: WorkflowGraph, id: string) => graph.edges.filter((e) => e.from === id).map((e) => `${e.to}:${e.condition ?? ""}`);

// Acme's profile and a repo with none: the template must run on both.
const profileVars = (toml: string) => lineProfileVars(resolveLineProfile(parseLineProfileText(toml).values).profile);
const ACME_VARS = profileVars(ACME_PROFILE);
const EMPTY_VARS = profileVars("");

// ── Station scripts, run for real against a scratch repo ─────────────────────
// A fake `cast` on PATH answers `ws path` with the repo and logs every other
// call, so the scripts run as the runner runs them: expanded, under bash.
describe("line.cast station scripts", () => {
  // Every script spawns bash, git and the fake cast; slow on a loaded machine.
  setDefaultTimeout(60_000);
  const graph = parseWorkflowSource(BUILTIN_WORKFLOW_TEMPLATES.line);
  let tmp: string;
  let repo: string;
  let log: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "line-scripts-"));
    repo = path.join(tmp, "repo");
    fs.mkdirSync(repo);
    spawnSync("git", ["init", "-q", repo]);
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin);
    log = path.join(tmp, "cast.log");
    fs.writeFileSync(path.join(bin, "cast"), `#!/bin/bash\nif [ "$1 $2" = "ws path" ]; then echo "${repo}"; exit 0; fi\nfor a in "$@"; do printf '%s\\n' "$a"; done >> "${log}"\necho --- >> "${log}"\nif [ "$1 $2" = "env eval" ] && [ -n "$FAKE_ENV_EVAL" ]; then echo "$FAKE_ENV_EVAL"; fi\nif [ "$1 $2" = "flow landed" ] && [ -n "$FAKE_NOT_LANDED" ]; then echo "$FAKE_NOT_LANDED"; exit ${"$"}{FAKE_LANDED_CODE:-1}; fi\nif [ "$1 $2" = "flow landed" ] && [ -n "$REAL_LANDED" ]; then exec bun "$REAL_LANDED" "$@"; fi\n`, { mode: 0o755 });
    env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const runDir = () => path.join(tmp, "run-files");
  // As the runner runs a station: the profile's values in the context, the
  // script expanded, and the run values a profile command names in its env.
  const run = (id: string, context: Record<string, string>) => {
    const ctx = { worktree: "line-ct-1", task_id: "ct-1", default_branch: "main", run_dir: runDir(), ...EMPTY_VARS, ...context };
    const r = spawnSync("bash", ["-c", expandScriptVars(graph.nodes.get(id)!.script!, ctx)], { cwd: tmp, env: { ...env, ...lineCommandEnv(ctx) }, encoding: "utf-8" });
    return { code: r.status, out: r.stdout, json: extractJsonOutput(r.stdout) as any };
  };
  // The eval station asks for the goal's environments first; with none it prints nothing.
  const envEvalCall = (dir: string) => ["env", "eval", "--task", "ct-1", "--out", `${dir}/env-eval.json`];
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("---\n").filter(Boolean).map((c) => c.trimEnd().split("\n")) : []);

  test("red: no reproduction, a passing one, and a failing one", () => {
    const none = run("red", { category: "code" });
    expect(none.code).toBe(0);
    expect(none.json).toEqual({ red: false, dir: runDir(), why: "no repro.sh" });
    fs.writeFileSync(path.join(runDir(), "repro.sh"), "exit 0\n");
    expect(run("red", { category: "code" }).json.red).toBe(false);
    fs.writeFileSync(path.join(runDir(), "repro.sh"), "echo 'expected 2, got 3'; exit 1\n");
    expect(run("red", { category: "code" }).json).toEqual({ red: true, dir: runDir(), why: "repro.sh fails" });
    expect(fs.readFileSync(path.join(runDir(), "red.log"), "utf-8")).toBe("expected 2, got 3\n");
    expect(calls()).toEqual([]);
  });

  test("red for a line cause: the recorded runs prove_line names must hold against the records, and a rerunnable check must fail", () => {
    // `cast line proof-check` holds when the proof file exists here; the real check is lineProof.test.ts.
    fs.writeFileSync(path.join(tmp, "bin", "cast"), `#!/bin/bash\nif [ "$1 $2" = "ws path" ]; then echo "${repo}"; exit 0; fi\nif [ "$1 $2" = "line proof-check" ]; then [ -f "$3" ] && { echo "holds: 1 recorded run shows it"; exit 0; }; echo "no $3"; exit 1; fi\n`, { mode: 0o755 });
    const missing = run("red", { category: "line" });
    expect(missing.code).toBe(0);
    expect(missing.json.red).toBe(false);
    expect(missing.json.why).toStartWith("the flow proof does not hold: no ");
    fs.mkdirSync(runDir(), { recursive: true });
    fs.writeFileSync(path.join(runDir(), "line-proof.json"), '{"runs":[]}');
    expect(run("red", { category: "line" }).json).toEqual({ red: true, dir: runDir(), why: "holds: 1 recorded run shows it" });
    fs.writeFileSync(path.join(runDir(), "repro.sh"), "exit 0\n");
    expect(run("red", { category: "line" }).json.red).toBe(false);
    fs.writeFileSync(path.join(runDir(), "repro.sh"), "echo 'prove has no failure edge'; exit 1\n");
    expect(run("red", { category: "line" }).json).toEqual({ red: true, dir: runDir(), why: "repro.sh fails" });
  });

  test("red for a prompt: the project's prove command shows the miss, run with the run's values; without one it passes with a note", () => {
    const prove = { category: "prompt", "line.commands.prove": 'test -s "$run_dir/freezes.txt" || { echo "no freezes for $task_id"; exit 1; }' };
    const missing = run("red", prove);
    expect(missing.code).toBe(0);
    expect(missing.json.red).toBe(false);
    expect(missing.json.why).toBe("the prove command did not show the miss on the base: no freezes for ct-1");
    fs.writeFileSync(path.join(runDir(), "freezes.txt"), "fz-1\n");
    expect(run("red", prove).json).toEqual({ red: true, dir: runDir(), why: "the prove command shows the miss on the base" });
    expect(calls()).toEqual([]);
    const none = run("red", { category: "prompt" });
    expect(none.json).toEqual({ red: true, dir: runDir(), why: "no prove command; passed with a note" });
    expect(calls()).toEqual([["task", "comment", "ct-1", "This project's flow profile names no prove command, so the prove station passed without showing the miss.", "-t", "progress"]]);
  });

  test("red for a prompt on a rerun: the branch carries the last round's fix, so the miss is shown on the merge base and the branch comes back", () => {
    const git = (...a: string[]) => spawnSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf-8" }).stdout.trim();
    fs.writeFileSync(path.join(repo, "prompt.txt"), "old\n");
    git("add", "."); git("commit", "-qm", "base"); git("branch", "-M", "main");
    git("checkout", "-qb", "codecast/line-ct-1");
    fs.writeFileSync(path.join(repo, "prompt.txt"), "fixed\n");
    git("commit", "-qam", "fix");
    // The miss shows only while the prompt is the old one.
    const prove = { category: "prompt", branch: "codecast/line-ct-1", "line.commands.prove": 'grep -q old prompt.txt' };
    expect(run("red", prove).json).toEqual({ red: true, dir: runDir(), why: "the prove command shows the miss on the base" });
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("codecast/line-ct-1");
    expect(fs.readFileSync(path.join(repo, "prompt.txt"), "utf-8")).toBe("fixed\n");
    // A worktree an earlier station left detached on the base still ends on the run's branch.
    git("checkout", "-q", "--detach", "main");
    expect(run("red", prove).json.red).toBe(true);
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("codecast/line-ct-1");
    // Uncommitted work is never carried to the base.
    fs.writeFileSync(path.join(repo, "prompt.txt"), "edited\n");
    expect(run("red", prove).json.why).toBe("the worktree has uncommitted changes, so it cannot go to the base to show the miss");
  });

  test("red for code on a rerun: the test prove added comes along to the base, the fix does not, and the branch comes back whole", () => {
    const git = (...a: string[]) => spawnSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf-8" }).stdout.trim();
    fs.writeFileSync(path.join(repo, "sum.sh"), "echo 3\n");
    git("add", "."); git("commit", "-qm", "base"); git("branch", "-M", "main");
    git("checkout", "-qb", "codecast/line-ct-1");
    // Round one: prove commits a new test, marked as the proof; the builder fixes the code it checks.
    fs.writeFileSync(path.join(repo, "sum.test.sh"), '[ "$(bash sum.sh)" = 4 ] || { echo "expected 4, got $(bash sum.sh)"; exit 1; }\n');
    git("add", "."); git("commit", "-qm", "test", "-m", "Line-Proof: ct-1");
    fs.writeFileSync(path.join(repo, "sum.sh"), "echo 4\n");
    git("commit", "-qam", "fix");
    fs.mkdirSync(runDir(), { recursive: true });
    fs.writeFileSync(path.join(runDir(), "repro.sh"), "bash sum.test.sh\n");
    // Run on the branch, the test passes; on the base with the test, it fails as the cause describes.
    expect(run("red", { category: "code", branch: "codecast/line-ct-1" }).json).toEqual({ red: true, dir: runDir(), why: "repro.sh fails" });
    expect(fs.readFileSync(path.join(runDir(), "red.log"), "utf-8")).toBe("expected 4, got 3\n");
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("codecast/line-ct-1");
    expect(git("status", "--porcelain")).toBe("");
    expect(fs.readFileSync(path.join(repo, "sum.sh"), "utf-8")).toBe("echo 4\n");
  });

  test("green: writes proof.json red then green for the card, and fails while the reproduction still fails", () => {
    const dir = runDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "red.log"), 'expected "2", got 3\n');
    fs.writeFileSync(path.join(dir, "repro.name"), "sum adds two numbers\n");
    fs.writeFileSync(path.join(dir, "repro.sh"), "echo still broken; exit 1\n");
    const ctx = {};
    expect(run("green", ctx).code).toBe(1);
    expect(proofSummary(JSON.parse(fs.readFileSync(path.join(dir, "proof.json"), "utf-8"))).stillRed).toEqual(["sum adds two numbers"]);
    fs.writeFileSync(path.join(dir, "repro.sh"), "echo ok; exit 0\n");
    expect(run("green", ctx).code).toBe(0);
    const proof = JSON.parse(fs.readFileSync(path.join(dir, "proof.json"), "utf-8"));
    expect(proof).toEqual({
      before: [{ name: "sum adds two numbers", ok: false, detail: "expected 2, got 3" }],
      after: [{ name: "sum adds two numbers", ok: true, detail: "ok" }],
    });
    expect(proofSummary(proof)).toMatchObject({ red: 1, fixed: 1, stillRed: [], broke: [] });
  });

  test("green for a line cause: its red names the recorded runs the line checked; with no check to rerun it writes no proof", () => {
    const dir = runDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "line-proof.log"), "holds: 2 recorded runs show it: ct-9 run th7abcd: prove failed\n");
    const none = run("green", { category: "line" });
    expect(none.code).toBe(0);
    expect(none.out).toContain("recorded runs only");
    expect(fs.existsSync(path.join(dir, "proof.json"))).toBe(false);
    fs.writeFileSync(path.join(dir, "repro.name"), "prove has a failure edge\n");
    fs.writeFileSync(path.join(dir, "repro.sh"), "exit 0\n");
    expect(run("green", { category: "line" }).code).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "proof.json"), "utf-8")).before).toEqual([
      { name: "prove has a failure edge", ok: false, detail: "holds: 2 recorded runs show it: ct-9 run th7abcd: prove failed" },
    ]);
  });

  test("eval runs the project's eval command in the worktree, then cast line eval-result over the reps it wrote", () => {
    const dir = runDir();
    // A failing exit with reps written still goes to the verdict: the eval command does no statistics (LP4).
    const evalCmd = { "line.commands.eval": 'pwd > "$run_dir/where"; echo "{}" > "$run_dir/reps.json"; exit 1' };
    expect(run("eval", evalCmd).code).toBe(0);
    expect(fs.realpathSync(fs.readFileSync(path.join(dir, "where"), "utf-8").trim())).toBe(fs.realpathSync(repo));
    expect(calls()).toEqual([envEvalCall(dir), ["line", "eval-result", "--reps", `${dir}/reps.json`, "--out", `${dir}/eval-result.json`]]);
  });

  test("eval reports the goal's environments, branch against base, on the task and in its output, and never decides its exit on them", () => {
    const dir = runDir();
    env.FAKE_ENV_EVAL = "L0 acme/smoke: +0.225 [+0.130, +0.320] over 4 cases, better (base ea-2, branch ea-1)";
    const out = run("eval", { "line.commands.eval": 'echo "{}" > "$run_dir/reps.json"' });
    delete env.FAKE_ENV_EVAL;
    expect(out.code).toBe(0);
    expect(out.out).toContain("L0 acme/smoke: +0.225");
    expect(calls()).toEqual([
      envEvalCall(dir),
      ["task", "comment", "ct-1", "Environments, the branch against its base:", "L0 acme/smoke: +0.225 [+0.130, +0.320] over 4 cases, better (base ea-2, branch ea-1)", "-t", "progress"],
      ["line", "eval-result", "--reps", `${dir}/reps.json`, "--out", `${dir}/eval-result.json`],
    ]);
  });

  test("eval fails when the command wrote no reps, never reading a stale file, and passes with a note when the project has none", () => {
    const dir = runDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "reps.json"), "{}\n");
    const crashed = run("eval", { "line.commands.eval": "echo boom; exit 2" });
    expect(crashed.code).toBe(2);
    expect(crashed.out).toContain(`the eval command exited 2 and wrote no ${dir}/reps.json`);
    expect(calls()).toEqual([envEvalCall(dir)]);
    expect(run("eval", {}).code).toBe(0);
    expect(calls()).toEqual([envEvalCall(dir), envEvalCall(dir), ["task", "comment", "ct-1", "This project's flow profile names no eval command, so the eval station passed without evals and the change is unscored.", "-t", "progress"]]);
  });

  test("ship runs the project's ship command and puts the one line it prints on the task; without one it runs Ship, which never merges on its own", () => {
    const branch = "codecast/line-ct-1";
    const landedCall = ["flow", "landed", "--branch", branch, "--as", branch, "--base", "main", "--files", "web/a.ts", "--since", "", "--out", `${runDir()}/merge.json`, "--run", "run_1"];
    const none = run("ship", { branch, change_files: "web/a.ts", run_id: "run_1", station_id: "ship__ship" });
    expect(none.code).toBe(0);
    expect(calls()).toEqual([
      ["ship", "run", "--task", "ct-1"],
      // Ship's session merges its pull request later: Land waits for it, an hour at most.
      [...landedCall, "--wait", "3600", "--node", "ship__ship"],
      ["task", "comment", "ct-1", "Merged: cast ship run exited 0 and said nothing", "-t", "progress"],
    ]);
    fs.rmSync(log);
    const ok = run("ship", { branch, change_files: "web/a.ts", run_id: "run_1", "line.commands.ship": 'echo "squashing" >&2; echo; echo "merged $branch for $task_id ($run_id); deploy pending"' });
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("squashing");
    const refused = run("ship", { "line.commands.ship": 'echo "not merged: no green eval gate"; exit 1' });
    expect(refused.code).toBe(1);
    expect(calls()).toEqual([
      landedCall,
      ["task", "comment", "ct-1", "Merged: merged codecast/line-ct-1 for ct-1 (run_1); deploy pending", "-t", "progress"],
      ["task", "comment", "ct-1", "Not merged: not merged: no green eval gate", "-t", "blocker"],
    ]);
  });

  // Nov 21 (ct-98322): the profile's ship command applied the change to a working tree and exited 0. Land said
  // Merged and Deploy waited a week for a commit on main that never came.
  test("ship fails at Not merged when the land command exited 0 but nothing reached main, and drops a stale merge.json", () => {
    const branch = "codecast/line-ct-1";
    const nothing = `Land reported success but ${branch} is not on main: nothing was merged`;
    fs.mkdirSync(runDir(), { recursive: true });
    fs.writeFileSync(path.join(runDir(), "merge.json"), '{"sha":"stale"}\n');
    env.FAKE_NOT_LANDED = nothing;
    const applied = run("ship", { branch, "line.commands.ship": 'echo "applied to the main checkout"' });
    const spawned = run("ship", { branch });
    delete env.FAKE_NOT_LANDED;
    expect(applied.code).toBe(1);
    expect(applied.out.trim().split("\n").pop()).toBe(nothing);
    expect(spawned.code).toBe(1);
    expect(spawned.out.trim().split("\n").pop()).toBe(nothing);
    expect(fs.existsSync(path.join(runDir(), "merge.json"))).toBe(false);
    expect(calls().filter((c) => c[0] === "task")).toEqual([
      ["task", "comment", "ct-1", `Not merged: ${nothing}`, "-t", "blocker"],
      ["task", "comment", "ct-1", `Not merged: ${nothing}`, "-t", "blocker"],
    ]);
  });

  // Nov 27 (sit, ct-102767 and ct-102776): a repository that ships straight to main ran its ship command, which pushed
  // the worktree's branch (restore-md) to main and deployed it, and Land said "Land reported success but
  // codecast/change-ct-N is not on main". The start Land read where the station began came back empty, since the name
  // in $branch did not resolve there, and with no start a tip main holds never reads as landed.
  test("ship finds a ship command's landing from the worktree it pushed, whatever $branch names where the station starts", () => {
    const g = (cwd: string, ...a: string[]) => {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf-8" });
      if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
      return r.stdout.trim();
    };
    const origin = path.join(tmp, "origin.git");
    g(tmp, "init", "-q", "--bare", "-b", "main", origin);
    g(repo, "remote", "add", "origin", origin);
    g(repo, "checkout", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "a.txt"), "base\n");
    g(repo, "add", "-A");
    g(repo, "commit", "-qm", "base");
    g(repo, "push", "-q", "origin", "main");
    const fork = g(repo, "rev-parse", "HEAD");
    g(repo, "checkout", "-q", "-b", "restore-md");
    fs.writeFileSync(path.join(repo, "a.txt"), "restored\n");
    g(repo, "commit", "-qam", "restore the markdown");
    env.REAL_LANDED = path.resolve(import.meta.dir, "..", "index.ts");
    const shipped = run("ship", { branch: "codecast/change-ct-1", change_files: "a.txt", run_id: "", "line.commands.ship": 'git push -q origin HEAD:main && echo "live: $(git rev-parse --short HEAD)"' });
    delete env.REAL_LANDED;
    const head = g(repo, "rev-parse", "HEAD");
    expect(g(repo, "rev-parse", "origin/main")).toBe(head);
    expect(shipped.code).toBe(0);
    expect(fs.readFileSync(path.join(runDir(), "since"), "utf-8").trim()).toBe(fork);
    expect(JSON.parse(fs.readFileSync(path.join(runDir(), "merge.json"), "utf-8")).sha).toBe(head);
    expect(calls().find((c) => c[0] === "flow")).toEqual(["flow", "landed", "--branch", head, "--as", "restore-md", "--base", "main", "--files", "a.txt", "--since", fork, "--out", `${runDir()}/merge.json`, "--run"]);
    expect(calls().filter((c) => c[0] === "task")).toEqual([["task", "comment", "ct-1", `Merged: live: ${head.slice(0, 7)}`, "-t", "progress"]]);
  });

  test("ship ends at Not merged without a blocker when Ship's pull request is still open after the wait", () => {
    const open = "The ship session's pull request https://github.com/o/r/pull/7 has not merged after 60m, so this run will not deploy the change";
    env.FAKE_NOT_LANDED = open;
    env.FAKE_LANDED_CODE = "2";
    const waited = run("ship", { branch: "codecast/line-ct-1" });
    delete env.FAKE_NOT_LANDED;
    delete env.FAKE_LANDED_CODE;
    expect(waited.code).toBe(1);
    expect(waited.out.trim().split("\n").pop()).toBe(open);
    expect(calls().filter((c) => c[0] === "task")).toEqual([["task", "comment", "ct-1", `Not merged: ${open}`, "-t", "progress"]]);
  });

  test("ship passes exit 7 through with the brief the command printed as the run's own builder file, counts the run's rounds, and adds no comment of its own", () => {
    const dir = runDir();
    const cmd = { run_id: "run_1", "line.commands.ship": 'echo "waiting on CI" >&2; printf "CI is red on PR #12.\\n- unit: auth.test.ts expected 2, got 3\\n"; exit 7' };
    const first = run("ship", cmd);
    expect(first.code).toBe(7);
    // Its whole stdout is the JSON: a bare count, so no path can break it.
    expect(first.out).toBe('{"ci_red_rounds": 1}\n');
    expect(fs.readFileSync(path.join(dir, "run_1-ci-brief.md"), "utf-8")).toBe("CI is red on PR #12.\n- unit: auth.test.ts expected 2, got 3\n");
    expect(run("ship", cmd).json.ci_red_rounds).toBe(2);
    // The command's own blocker is the brief: nothing goes on the task after it.
    expect(calls()).toEqual([]);
    const silent = run("ship", { run_id: "run_1", "line.commands.ship": "exit 7" });
    expect(silent.code).toBe(7);
    expect(silent.json.ci_red_rounds).toBe(3);
    expect(fs.readFileSync(path.join(dir, "run_1-ci-brief.md"), "utf-8")).toContain("read the task's latest blocker comment");
    // The task's run dir is shared by every run on it: a later run counts its own rounds from 0.
    expect(run("ship", { ...cmd, run_id: "run_2" }).json.ci_red_rounds).toBe(1);
    expect(fs.existsSync(path.join(dir, "run_2-ci-brief.md"))).toBe(true);
    // Exit 3 still asks for a rebase.
    expect(run("ship", { "line.commands.ship": 'echo "main moved"; exit 3' }).code).toBe(3);
    expect(calls()).toEqual([["task", "comment", "ct-1", "Rebasing again: main moved", "-t", "progress"]]);
  });

  test("dissolve: a miss that did not reproduce, and findings that were the judge's own mistake", () => {
    expect(run("dissolve", {}).json).toEqual({ dissolved: "no_repro" });
    fs.mkdirSync(runDir(), { recursive: true });
    const moments = [
      { judge: "comms", finding: "f-1", sentence: "The reply reports no problem about a call that reached voicemail.", name: "voicemail" },
      { judge: "comms", finding: "f-2", sentence: "The reply reports no problem about a contact who went quiet.", name: "went quiet" },
    ];
    fs.writeFileSync(path.join(runDir(), "judge-defects.json"), JSON.stringify(moments, null, 1));
    const judged = run("dissolve", { run_id: "run_1" });
    expect(judged.code).toBe(0);
    expect(judged.json).toEqual({ dissolved: "judge_defect", moments: 2 });
    expect(calls()).toEqual([
      ["task", "done", "ct-1", "-m", "Dissolved: the miss did not reproduce. The evidence is in the prove comment."],
      // Each finding is marked wrong for its diagnosis (learning-loop.md LL11).
      ["signal", "judge-defects", path.join(runDir(), "judge-defects.json"), "--run=run_1"],
      ["task", "done", "ct-1", "-m", "Dissolved: the findings were the judge's own mistake. 2 moments are recorded for that judge's evals; the prove comment has the evidence."],
    ]);
  });

  test("unproven parks the cause at open with what Prove tried, leaving a hand's own handoff in review", () => {
    expect(run("unproven", { handoff: "none", "prove.output": "No test could reach the daemon's socket." }).code).toBe(0);
    expect(run("unproven", { handoff: "needs_context", "prove.output": "" }).code).toBe(0);
    // A hand that never spawned leaves no output: the run's last error stands in.
    expect(run("unproven", { handoff: "none", last_error: "spawn failed" }).code).toBe(0);
    const parked = "Parked at prove: Prove wrote no proof, so the miss was neither shown nor ruled out. Rerun the flow once it can be shown.";
    expect(calls()).toEqual([
      ["task", "update", "ct-1", "-s", "open"],
      ["task", "comment", "ct-1", `${parked} What Prove tried: No test could reach the daemon's socket.`, "-t", "blocker"],
      ["task", "comment", "ct-1", parked, "-t", "blocker"],
      ["task", "update", "ct-1", "-s", "open"],
      ["task", "comment", "ct-1", `${parked} What Prove tried: spawn failed`, "-t", "blocker"],
    ]);
  });

  test("park, drop, reopen, dissolve, watch and the card nodes call cast with the run's values", () => {
    run("park", { readiness: "needs_context", goal_ref: "in-3:activation", readiness_note: "which account?" });
    run("park", { readiness: "ready", goal_ref: "none", readiness_note: "" });
    run("drop", {});
    run("drop", { "human.message": "not worth it" });
    run("reopen", {});
    run("dissolve", {});
    run("watch", {});
    const dir = "/run/cast-line";
    expect(run("card_draft", { run_dir: dir }).code).toBe(0);
    const words = JSON.stringify({ question: "Should a title name the work?", recommend: "ship", why: "All checks are green.", page: "/run/present/page.html" });
    run("card", { run_dir: dir, "card_write.json": words });
    expect(calls()).toEqual([
      ["task", "comment", "ct-1", "Parked at ground: readiness needs_context, goal in-3:activation. which account?", "-t", "blocker"],
      ["task", "comment", "ct-1", "Parked at ground: readiness ready, goal none. ", "-t", "progress"],
      ["task", "drop", "ct-1", "-m", "Dropped at the gate."],
      ["task", "drop", "ct-1", "-m", "Dropped at the gate. not worth it"],
      ["task", "update", "ct-1", "-s", "in_progress"],
      ["task", "done", "ct-1", "-m", "Dissolved: the miss did not reproduce. The evidence is in the prove comment."],
      ["task", "update", "ct-1", "--watch-days", "7"],
      ["card", "build", "--task", "ct-1", "--dir", dir, "--base", "main", "--json"],
      ["card", "build", "--task", "ct-1", "--dir", dir, "--base", "main", "--publish", "--words", words],
    ]);
  });
});
