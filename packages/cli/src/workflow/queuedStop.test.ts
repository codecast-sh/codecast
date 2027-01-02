// A station that only waits in a queue is stopped once the round's review has asked for changes, and in no other case
// (ct-116989). The change flow itself, with its real check script, is in codecastChange.e2e.test.ts.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { executeCommand } from "./commandStation";
import { parseWorkflowSource } from "./parser";
import { branchWords, changesAsked, freshVerdict } from "./queuedStop";
import { readCheckpoint } from "./runResume";
import { lineRunDir, runWorkflow, type RunOptions } from "./runner";
import type { WorkflowNode } from "./types";

isolateCodecastDirEachTest();
let tmp = "";
let origLog: typeof console.log;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "queued-stop-")); origLog = console.log; console.log = () => {}; });
afterEach(() => { console.log = origLog; fs.rmSync(tmp, { recursive: true, force: true }); });

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const station = (script: string) => ({ id: "check", label: "Check", type: "command", timeout: 60, script }) as WorkflowNode;

describe("one station", () => {
  test("queued when nobody waits for it any more: it ends with all it started, and says it did not run", async () => {
    const ctx: Record<string, string> = {};
    const pid = path.join(tmp, "pid"), mark = path.join(tmp, "mark");
    const began = Date.now();
    // The waiting part in a process group of its own, as flow-check.sh runs each ask. Its pid from a child: macOS's bash 3.2 has no $BASHPID.
    const script = `echo typecheck > "$CAST_STATION_QUEUED.new"; mv "$CAST_STATION_QUEUED.new" "$CAST_STATION_QUEUED"; echo "$CAST_STATION_QUEUED" > ${mark}; set -m; ( sh -c 'echo $PPID' > ${pid}; exec sleep 50 ) & wait`;
    expect(await executeCommand(station(script), ctx, tmp, { unwanted: Promise.resolve(), graceMs: 500 })).toBe("failure");
    expect(Date.now() - began).toBeLessThan(40_000);
    expect(ctx["check.output"]).toStartWith("The typecheck did not run: it was still queued when the review asked for changes");
    // No exit code, so no edge reads it as "nowhere to typecheck" (2).
    expect(ctx["check.exit_code"]).toBeUndefined();
    expect(alive(Number(fs.readFileSync(pid, "utf-8")))).toBe(false);
    expect(fs.existsSync(fs.readFileSync(mark, "utf-8").trim())).toBe(false);
  }, 60_000);

  test("running when nobody waits for it any more: it finishes, and stops only if it queues again", async () => {
    const done: Record<string, string> = {};
    expect(await executeCommand(station(`echo x > "$CAST_STATION_QUEUED"; rm "$CAST_STATION_QUEUED"; sleep 3; echo clean`), done, tmp, { unwanted: new Promise((r) => setTimeout(r, 1_500)) })).toBe("success");
    expect(done["check.output"]).toBe("clean");
    const again: Record<string, string> = {};
    expect(await executeCommand(station(`sleep 2; echo typecheck > "$CAST_STATION_QUEUED.new"; mv "$CAST_STATION_QUEUED.new" "$CAST_STATION_QUEUED"; sleep 50`), again, tmp, { unwanted: Promise.resolve(), graceMs: 500 })).toBe("failure");
    expect(again["check.output"]).toContain("did not run");
  }, 60_000);

  test("queued while its answer is still wanted: it is left alone, and its mark goes with it", async () => {
    const ctx: Record<string, string> = {};
    expect(await executeCommand(station(`echo x > "$CAST_STATION_QUEUED"; sleep 2; echo "$CAST_STATION_QUEUED"`), ctx, tmp, { unwanted: new Promise(() => {}) })).toBe("success");
    expect(fs.existsSync(ctx["check.output"]!)).toBe(false);
  }, 60_000);
});

describe("the round's verdict", () => {
  const reviewer = { id: "review", type: "agent" } as WorkflowNode;
  const asked = async (tasks: any[], branch = reviewer) => {
    let reads = 0;
    let yes = false;
    const c = changesAsked({ ref: "ct-1", since: 100, everyMs: 1, read: async () => { const t = tasks[Math.min(reads++, tasks.length - 1)]; if (t === "throws") throw new Error("down"); return t; } });
    void c.asked.then(() => { yes = true; });
    c.ended(branch);
    await new Promise((r) => setTimeout(r, 100));
    c.end();
    return { yes, reads };
  };
  const task = (verdict: string, at = 200) => ({ review_verdict: { verdict, at } });

  test("only changes written in this round counts, read again only while the server does not answer", async () => {
    expect(await asked([task("changes")])).toEqual({ yes: true, reads: 1 });
    for (const t of [task("approve"), task("reject"), task("changes", 50), {}]) expect(await asked([t])).toEqual({ yes: false, reads: 1 });
    expect(await asked([null, "throws", task("changes")])).toEqual({ yes: true, reads: 3 });
    expect(await asked([task("changes")], { id: "ci", type: "command" } as WorkflowNode)).toEqual({ yes: false, reads: 0 });
    expect([freshVerdict(task("approve"), 200), freshVerdict(task("approve"), 201)]).toEqual(["approve", "none"]);
  });

  test("a failed branch's words are said once", () => {
    expect(branchWords("it broke", "it broke")).toBe("it broke");
    expect(branchWords("it ran", "exit 3")).toBe("it ran\nexit 3");
    expect(branchWords(undefined, undefined)).toBe("failed");
  });
});

test("a round restarted after its review asked for changes stops the queued check on the verdict it already has", async () => {
  const graph = () => parseWorkflowSource(`digraph line {
    start [shape=Mdiamond]
    checks [label="Checks", shape=component]
    check [label="Check", shape=parallelogram, timeout=60, script="echo typecheck > \\"$CAST_STATION_QUEUED.new\\"; mv \\"$CAST_STATION_QUEUED.new\\" \\"$CAST_STATION_QUEUED\\"; echo asked >> $run_dir/check.log; sleep 50"]
    review [label="Review", backend=session, agent=claude, prompt="review it"]
    read [label="Read", shape=tripleoctagon]
    brief [label="Brief", shape=parallelogram, script="printf %s $stop_reason > $run_dir/brief.txt"]
    exit [shape=Msquare]
    start -> checks
    checks -> check
    checks -> review
    check -> read
    review -> read
    read -> brief [condition="check.outcome = failure or review_verdict = changes"]
    brief -> exit
  }`);
  const runId = `run-queued-${Math.random().toString(36).slice(2, 10)}`;
  const taskId = `ct-${runId}`;
  const runDir = lineRunDir(tmp, `line-${taskId}`);
  const origFetch = globalThis.fetch;
  let dead = true;
  let spawned = 0;
  let at = 0;
  globalThis.fetch = (async (url: any, init: any) => {
    const route = String(url).replace(/^https?:\/\/[^/]+/, "");
    const body = JSON.parse(init?.body || "{}");
    const reply = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (route === "/cli/spawn") { spawned++; at = Date.now(); return reply({ conversation_id: "conv_1", short_id: "jx1" }); }
    if (route === "/cli/inbox") return reply({ sessions: [{ id: body.session_ids[0], work_state: "done", is_live: false }] });
    if (route === "/cli/sessions/state/get") return reply({ state: "done", status: "done" });
    // The first runner never hears the verdict: it is dead by then.
    if (route === "/cli/work/get") return dead && at ? new Promise<Response>(() => {}) : reply({ title: "t", status: "in_progress", ...(at ? { review_verdict: { verdict: "changes", note: "say good", at } } : {}) });
    return reply({ ok: true });
  }) as typeof fetch;
  const options = (extra: Partial<RunOptions> = {}): RunOptions => ({ cwd: tmp, runId, taskId, runSession: "conv_run", apiToken: "tok", convexSiteUrl: "https://convex.test", pollIntervalMs: 1, ...extra });
  try {
    void runWorkflow(graph(), options());
    await pollUntil(() => readCheckpoint(runDir, runId)?.context["checks.finished"] === "review", "the review finished with the check queued", { ms: 20_000 });
    dead = false;
    const began = Date.now();
    expect(await runWorkflow(graph(), options({ resume: { status: "running", current_node_id: "checks", node_statuses: [{ node_id: "start", status: "completed", outcome: "success", completed_at: 1 }] } }))).toBe("completed");
    expect(Date.now() - began).toBeLessThan(40_000);
    expect(spawned).toBe(1);
    const brief = fs.readFileSync(path.join(runDir, "brief.txt"), "utf-8");
    expect(brief.split("The typecheck did not run").length).toBe(2);
    expect(brief).toContain("say good");
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}, 60_000);
