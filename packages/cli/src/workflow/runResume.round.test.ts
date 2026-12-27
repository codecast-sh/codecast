import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseWorkflowSource } from "./parser.js";
import { lineRunDir, runWorkflow, type RunOptions } from "./runner.js";
import { readCheckpoint, resumePoint, type ResumeRow } from "./runResume.js";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
import { acquireFileSlot } from "../lockFile.js";
import { machineSlotDir } from "../machineSlot.js";
import { pollUntil } from "../test-helpers/pollUntil.js";

isolateCodecastDirEachTest();

// The change flow's checks: the join routes on the verdict the review wrote on the task during the round. Both runs of
// Dec 22 (ct-116871, ct-116894) restarted with the review finished and CI still running, and stopped at "No verdict".
describe("a round restarted during its checks reads the verdicts of its own round", () => {
  const checks = (slot = "") => parseWorkflowSource(`digraph line {
    start [shape=Mdiamond]
    checks [label="Checks", shape=component${slot}]
    ci [label="CI", backend=session, agent=claude, prompt="run ci"]
    review [label="Review", shape=parallelogram, script="mkdir -p $run_dir && echo ran >> $run_dir/review.log"]
    read [label="Read", shape=tripleoctagon]
    brief [label="Brief", shape=parallelogram, script="echo briefed >> $run_dir/route.log"]
    merge [label="Merge", shape=parallelogram, script="echo merged >> $run_dir/route.log"]
    none [label="No verdict", shape=parallelogram, script="echo no verdict >> $run_dir/route.log"]
    exit [shape=Msquare]
    start -> checks
    checks -> ci
    checks -> review
    ci -> read
    review -> read
    read -> merge [condition="review_verdict = approve"]
    read -> brief [condition="review_verdict = changes"]
    read -> none [condition="review_verdict = none"]
    brief -> checks
    merge -> exit
    none -> exit
  }`);
  let tmpDir: string, runId: string, taskId: string, runDir: string;
  let origFetch: typeof fetch, origLog: typeof console.log;
  let calls: Array<{ route: string; body: any }>;
  /** The hand whose reads never come back: its runner is dead from there on. */
  let hangHand: string | null;
  let task: () => Record<string, unknown>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-resume-round-"));
    runId = `run-round-${Math.random().toString(36).slice(2, 10)}`;
    taskId = `ct-${runId}`;
    runDir = lineRunDir(tmpDir, `line-${taskId}`);
    calls = [];
    hangHand = null;
    let spawned = 0;
    origFetch = globalThis.fetch;
    origLog = console.log;
    console.log = () => {};
    globalThis.fetch = (async (url: any, init: any) => {
      const route = String(url).replace(/^https?:\/\/[^/]+/, "");
      const body = JSON.parse(init?.body || "{}");
      calls.push({ route, body });
      const reply = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
      if (route === "/cli/spawn") return reply({ conversation_id: `conv_${++spawned}`, short_id: `jx${spawned}` });
      if (route === "/cli/inbox") return hangHand && body.session_ids?.[0] === hangHand ? new Promise<Response>(() => {}) : reply({ sessions: [{ id: body.session_ids[0], work_state: "done", thread_state_status: "done", is_live: false }] });
      if (route === "/cli/sessions/state/get") return reply({ state: "done", status: "done" });
      if (route === "/cli/work/get") return reply(task());
      return reply({ ok: true });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = origFetch;
    console.log = origLog;
    for (const dir of [tmpDir, runDir]) fs.rmSync(dir, { recursive: true, force: true });
  });

  const options = (extra: Partial<RunOptions> = {}): RunOptions => ({ cwd: tmpDir, runId, taskId, runSession: "conv_run", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1, ...extra });

  const reviews = () => { try { return fs.readFileSync(path.join(runDir, "review.log"), "utf-8").trim().split("\n").length; } catch { return 0; } };
  const route = () => fs.readFileSync(path.join(runDir, "route.log"), "utf-8").trim().split("\n");
  /** The review's verdict of one round, written as that round's review runs and standing on the task from then on. */
  const verdictOf = (round: number, verdict: string) => {
    let at = 0;
    return () => {
      if (!at && reviews() >= round) at = fs.statSync(path.join(runDir, "review.log")).mtimeMs;
      return { title: "t", status: "in_progress", ...(at ? { review_verdict: { verdict, at } } : {}) };
    };
  };
  /** Drives the run until its runner dies in `round`, CI still running and that round's review finished. */
  const dieInRound = async (round: number, slot?: string) => {
    const hand = hangHand = `conv_${round}`;
    void runWorkflow(checks(slot), options());
    await pollUntil(() => readCheckpoint(runDir, runId)?.context["checks.finished"] === "review"
      && calls.some((c) => c.route === "/cli/inbox" && c.body.session_ids?.[0] === hand), `round ${round} with its review finished and CI running`);
    task();
    hangHand = null;
    await new Promise((r) => setTimeout(r, 20));
  };
  const resume = (over: Partial<ResumeRow> = {}, slot?: string) => runWorkflow(checks(slot), options({ resume: { ...over, status: "running", current_node_id: "checks", node_statuses: [{ node_id: "start", status: "completed", outcome: "success", completed_at: 1 }] } }));

  test("a review that approved before the restart merges, and is not run again", async () => {
    task = verdictOf(1, "approve");
    await dieInRound(1);
    expect(await resume()).toBe("completed");
    expect(reviews()).toBe(1);
    expect(route()).toEqual(["merged"]);
  }, 30000);

  test("a round with only its session left waits for no place on a machine that is full", async () => {
    const slot = `, machine_slot="change_checks"`;
    process.env.CAST_CHANGE_CHECKS_MAX = "1";
    try {
      task = verdictOf(1, "approve");
      await dieInRound(1, slot);
      const held = await acquireFileSlot(machineSlotDir("change_checks"), 1, { waitMs: 5_000 });
      expect(await resume({}, slot)).toBe("completed");
      held();
      expect(route()).toEqual(["merged"]);
    } finally {
      delete process.env.CAST_CHANGE_CHECKS_MAX;
    }
  }, 30000);

  // `cast workflow resume <task> --at checks` picks a stopped run up on its own branch once what failed is fixed: the
  // approval was of the code before that fix, and Land never compares the two.
  test("a run a person resumes as a new attempt reviews again: the stopped attempt's approval does not merge it", async () => {
    task = verdictOf(1, "approve");
    await dieInRound(1);
    expect(await resume({ visits_reset_at: Date.now() })).toBe("completed");
    expect(reviews()).toBe(2);
    expect(route()).toEqual(["no verdict"]);
  }, 30000);

  // The run saves its checkpoint on entering the checks, then parks the subject, and only then starts the round: a
  // runner that dies in between leaves a checkpoint of the new attempt's own, which a plain restart takes as it is.
  test("a new attempt whose runner dies before its checks begin still reviews again on the next restart", async () => {
    task = verdictOf(1, "approve");
    await dieInRound(1);
    fs.writeFileSync(path.join(runDir, "change.json"), JSON.stringify({ source: "branch", branch: "b", worktree: "w", conversation: "conv_subject" }));
    hangHand = "conv_subject";
    calls.length = 0;
    void resume({ visits_reset_at: Date.now() });
    await pollUntil(() => calls.some((c) => c.route === "/cli/inbox" && c.body.session_ids?.[0] === "conv_subject"), "the new attempt parking its subject");
    expect(reviews()).toBe(1);
    expect(readCheckpoint(runDir, runId)).toMatchObject({ node_id: "checks", started: true });
    fs.rmSync(path.join(runDir, "change.json"));
    hangHand = null;
    expect(await resume()).toBe("completed");
    expect(reviews()).toBe(2);
    expect(route()).toEqual(["no verdict"]);
  }, 30000);

  test("a resume that does not go on with a round leaves nothing of one in the context, wherever it starts", () => {
    const context = { "checks.started_at": "1000", "checks.finished": "review", "ci.conversation_id": "conv_1", "ci.session_id": "jx1", kept: "yes" };
    const cp = { run_id: runId, node_id: "checks", started: true, visit_counts: {}, completed: ["start"], node_outcomes: {}, context, at: 2000 };
    const at = (node: string, over: Partial<ResumeRow> = {}) => resumePoint(checks(), { status: "running", current_node_id: node, ...over }, cp)!.context;
    expect(at("checks")).toMatchObject(context);
    expect(at("checks", { visits_reset_at: 3000 })).toEqual({ kept: "yes" });
    expect(Object.keys(at("brief")).filter((k) => k.startsWith("checks."))).toEqual([]);
  });

  test("a new attempt waits on none of the stopped attempt's hands at its checks", () => {
    const cp = { run_id: runId, node_id: "checks", started: true, visit_counts: {}, completed: ["start"], node_outcomes: {}, context: { "checks.started_at": "1000", "checks.finished": "review", "ci.conversation_id": "conv_1" }, at: 2000 };
    const at = { status: "running", current_node_id: "checks" };
    expect(resumePoint(checks(), at, cp)).toMatchObject({ hands: { ci: "conv_1" }, finished: ["review"], round_started: 1000 });
    const again = resumePoint(checks(), { ...at, visits_reset_at: 3000 }, cp)!;
    expect(again).toMatchObject({ hands: {}, finished: [] });
    expect(again.round_started).toBeUndefined();
  });

  test("the round after the restarted one starts its own clock: the restarted round's verdict is not read twice", async () => {
    task = verdictOf(1, "changes");
    await dieInRound(1);
    expect(await resume()).toBe("completed");
    expect(reviews()).toBe(2);
    expect(route()).toEqual(["briefed", "no verdict"]);
  }, 30000);

  test("a second round restarted during its checks still ignores the first round's verdict", async () => {
    task = verdictOf(1, "changes");
    await dieInRound(2);
    expect(await resume()).toBe("completed");
    expect(reviews()).toBe(2);
    expect(route()).toEqual(["briefed", "no verdict"]);
  }, 30000);

  test("a start time is the restarted round's only when the checkpoint stands in that round", () => {
    const cp = (node_id: string, started: boolean) => ({ run_id: runId, node_id, started, visit_counts: {}, completed: ["start"], node_outcomes: {}, context: { "checks.started_at": "1000", "checks.finished": "review" }, at: 2000 });
    const at = { status: "running", current_node_id: "checks" };
    expect(resumePoint(checks(), at, cp("checks", true))!.round_started).toBe(1000);
    expect(resumePoint(checks(), at, cp("checks", false))!.round_started).toBeUndefined();
    // A run moved back to its checks from another station starts a round of its own.
    expect(resumePoint(checks(), at, cp("merge", true))!.round_started).toBeUndefined();
  });
});
