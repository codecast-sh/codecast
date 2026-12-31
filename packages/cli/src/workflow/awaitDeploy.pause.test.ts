// Pause-aware deadlines in awaitDeploy (ct-118339 / ct-118161): a repository
// pause stops every codecast-sent target (`auto`, `release`, `press`/person-sent),
// so time spent paused stands still against both per-target deadlines and the
// 25h active cap. Targets that deploy themselves on push (`push`: web, intern)
// and `before_push` targets Merge already sent are not held by a pause. An
// endless pause stops cleanly after 7 days of wall-clock time (not "stuck"),
// noting that production has been paused that long and the change is on main.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { DEPLOY_PAUSE_CAP_MS, DEPLOY_WAIT_CAP_MS, parseDeployTargets } from "@codecast/shared/contracts/deployTargets";
import { deployStopOf, failedDeploysOf, stuckTargetsOf } from "@codecast/shared/contracts/deployStop";
import { parseWorkflowSource } from "./parser";
import { restartHint } from "./runsCli";
import {
  awaitDeploy,
  deployDuties,
  lineHeld,
  type DeployClock,
  type DeployTargetRow,
  type DeployWaitIO,
  type MainCi,
} from "./awaitDeploy";

const SHA = "42dc50915b400000000000000000000000000001";
const HEAD = "42dc50915b400000000000000000000000000001";
const MIN = 60_000;
const HOUR = 60 * MIN;
const GREEN: MainCi = { state: "passed", red: [] };
const dp = (short_id: string, status: string, sha = SHA) => ({ short_id, status, sha, created_at: 10, live_at: status === "live" ? 20 : null });

const targets = parseDeployTargets({
  target: [
    { name: "production", run: "deploy.sh", policy: "auto", deadline: "3h", when: "backend/**" },
    { name: "line-flows", run: "publish-flows.sh", policy: "auto", when: "line/**" },
    { name: "web", runs: "push", when: "landing/**" },
    { name: "mobile", run: "ota.sh", policy: "release", deadline: "45m", when: "mobile/**" },
    { name: "desktop", run: "release.sh", policy: "press", deadline: "1h", when: "desktop/**" },
    { name: "after-prod", run: "post.sh", policy: "release", after: "production", deadline: "30m", when: "post/**" },
    { name: "convex", ship: "convex", policy: "release" },
  ],
}, [{ name: "convex", when: ["convex/**"], run: "convex-deploy.sh", stage: "before_push" }]);

function harness(
  rowsAt: (tick: number, now: number) => DeployTargetRow[] | null,
  opts: {
    start?: number;
    clock?: DeployClock | null;
    between?: DeployWaitIO["between"];
  } = {},
) {
  let now = opts.start ?? Date.UTC(2026, 11, 24, 14, 37);
  let tick = 0;
  let saved: DeployClock | null = opts.clock ? structuredClone(opts.clock) : null;
  const lines: string[] = [];
  const blocks: string[] = [];
  const sends: Array<{ targets: string[]; tick: number }> = [];
  const io: DeployWaitIO = {
    now: () => now,
    sleep: async (ms) => { now += ms; tick++; },
    mainHead: async () => HEAD,
    targets: async () => rowsAt(tick, now),
    carries: async (sha) => sha === SHA,
    mainCi: async () => GREEN,
    redSince: async () => null,
    send: async (ts) => { sends.push({ targets: ts, tick }); return new Promise(() => {}); },
    progress: (l) => lines.push(l),
    block: async (t) => { blocks.push(t); },
    clock: { load: () => (saved ? structuredClone(saved) : null), save: (c) => { saved = structuredClone(c); } },
    ...(opts.between ? { between: opts.between } : {}),
  };
  return { io, lines, blocks, sends, clock: () => saved, at: () => now };
}

describe("awaitDeploy pause-aware deadlines", () => {
  test("a 42-hour pause (past the 25h active cap) stands still, lifts, and goes live", async () => {
    const start = Date.UTC(2026, 11, 24, 14, 37);
    const liftAt = start + 42 * HOUR;
    const liveAt = liftAt + 20 * MIN;
    const f = harness((_tick, now) => {
      const paused = now < liftAt;
      const live = now >= liveAt;
      return [
        { name: "production", auto_held: paused ? { at: start, why: "production is paused" } : null, history: live ? [dp("dp-100", "live")] : [] } as any,
        { name: "line-flows", auto_held: paused ? { at: start, why: "production is paused" } : null, history: live ? [dp("dp-101", "live")] : [] } as any,
      ];
    }, { start });

    const r = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["backend/a.ts", "line/change.cast"]), intervalMs: 20 * MIN }, f.io);
    expect(r).toEqual({ code: 0, line: "Live: 42dc509 on production dp-100, line-flows dp-101." });
    expect(f.blocks).toEqual([]);
    expect(f.lines.some((l) => l.includes("paused"))).toBe(true);
    expect(f.at()).toBe(liveAt);
  });

  test("pause starting mid-wait (42h) banks elapsed time; if the deploy really hangs after lift it ends as Deploy stuck with only the time left", async () => {
    const start = Date.UTC(2026, 11, 24, 15, 0);
    // Active 20m -> paused 42h -> active: hits 30m deadline right after 10m of resumed active time (not reset to 30m).
    const f = harness((_tick, now) => {
      const paused = now >= start + 20 * MIN && now < start + 20 * MIN + 42 * HOUR;
      return [{ name: "line-flows", auto_held: paused ? { at: start + 20 * MIN, why: "production is paused" } : null, history: [] } as any];
    }, { start });

    const r = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["line/change.cast"]), intervalMs: 5 * MIN }, f.io);
    expect(r.code).toBe(5);
    expect(r.line).toContain("Deploy stuck: line-flows is not live with 42dc509 after 30m");
    expect(f.at()).toBe(start + 20 * MIN + 42 * HOUR + 15 * MIN);
  });

  test("25h active cap stands still during a 42h pause and still fires once 25h of unpaused active time elapses", async () => {
    const start = Date.UTC(2026, 11, 24, 15, 0);
    // Target held on red main CI for 2h active -> 42h production pause -> red main CI resumes -> hits 25h active cap after 23h more active (42h + 25h wall clock).
    const pauseStart = start + 2 * HOUR;
    const pauseEnd = pauseStart + 42 * HOUR;
    let now = start;
    const f = harness((_tick, t) => {
      now = t;
      const paused = t >= pauseStart && t < pauseEnd;
      return [{ name: "production", auto_held: paused ? { at: pauseStart, why: "production is paused" } : null, history: [] } as any];
    }, { start });
    f.io.mainCi = async () => ({ state: "failed", red: ["test-backend"] });

    const r = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["backend/a.ts"]), intervalMs: 30 * MIN }, f.io);
    expect(r.code).toBe(5);
    expect(r.line).toContain("Deploy stuck: production is not live with 42dc509 after 25h, the longest a run waits");
    // Must end at ~42h paused + 25h30m active, never at 25h wall clock.
    expect(now - start).toBe(42 * HOUR + 25.5 * HOUR);
  });

  test("repeated pauses only sum unpaused active time toward the deadline", async () => {
    const start = Date.UTC(2026, 11, 24, 15, 0);
    // 10m active -> 2h pause -> 10m active -> 2h pause -> 5m active -> live (25m active < 30m).
    const f = harness((_tick, now) => {
      const m = now - start;
      const p1 = m >= 10 * MIN && m < 10 * MIN + 2 * HOUR;
      const p2 = m >= 20 * MIN + 2 * HOUR && m < 20 * MIN + 4 * HOUR;
      const live = m >= 25 * MIN + 4 * HOUR;
      return [{ name: "line-flows", auto_held: p1 || p2 ? { at: start, why: "production is paused" } : null, history: live ? [dp("dp-102", "live")] : [] } as any];
    }, { start });

    const r = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["line/change.cast"]), intervalMs: 5 * MIN }, f.io);
    expect(r).toEqual({ code: 0, line: "Live: 42dc509 on line-flows dp-102." });
  });

  test("station re-run or CLI re-exec mid-pause preserves banked elapsed time and paused state via saved clock", async () => {
    const start = Date.UTC(2026, 11, 24, 15, 0);
    // Phase 1: 15m active, then pause begins at +15m; CLI re-execs at +1h15m (mid-pause).
    let handedClock: DeployClock | null = null;
    const f1 = harness((_tick, now) => {
      const paused = now >= start + 15 * MIN;
      return [{ name: "line-flows", auto_held: paused ? { at: start + 15 * MIN, why: "production is paused" } : null, history: [] } as any];
    }, {
      start,
      between: async (place) => {
        if (f1.at() >= start + 1 * HOUR + 15 * MIN) {
          handedClock = structuredClone(place.clock);
          throw new Error("REEXEC");
        }
      },
    });
    await expect(awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["line/change.cast"]), intervalMs: 5 * MIN }, f1.io)).rejects.toThrow("REEXEC");
    expect(handedClock).not.toBeNull();

    // Phase 2: new CLI starts at +3h15m (still paused until +4h15m), then goes live 10m after lift (25m total active < 30m).
    const f2 = harness((_tick, now) => {
      const paused = now < start + 4 * HOUR + 15 * MIN;
      const live = now >= start + 4 * HOUR + 25 * MIN;
      return [{ name: "line-flows", auto_held: paused ? { at: start + 15 * MIN, why: "production is paused" } : null, history: live ? [dp("dp-103", "live")] : [] } as any];
    }, { start: start + 3 * HOUR + 15 * MIN, clock: handedClock });

    const r2 = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["line/change.cast"]), intervalMs: 5 * MIN }, f2.io);
    expect(r2).toEqual({ code: 0, line: "Live: 42dc509 on line-flows dp-103." });
  });

  test("unread stretch while paused does not burn deadline; unread stretch while active still times out", async () => {
    const start = Date.UTC(2026, 11, 24, 15, 0);
    // Paused at t=0, server unreadable from +10m to +2h, pause lifts at +2h10m, live at +2h20m.
    const fPaused = harness((_tick, now) => {
      const m = now - start;
      if (m >= 10 * MIN && m < 2 * HOUR) return null;
      const paused = m < 2 * HOUR + 10 * MIN;
      const live = m >= 2 * HOUR + 20 * MIN;
      return [{ name: "line-flows", auto_held: paused ? { at: start, why: "production is paused" } : null, history: live ? [dp("dp-104", "live")] : [] } as any];
    }, { start });
    expect(await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["line/change.cast"]), intervalMs: 10 * MIN }, fPaused.io))
      .toEqual({ code: 0, line: "Live: 42dc509 on line-flows dp-104." });

    // Active at t=0, server unreadable from +10m onward -> still hits 30m deadline and reports unread duration.
    const fActive = harness((_tick, now) => (now - start < 10 * MIN ? [{ name: "line-flows", history: [] }] : null), { start });
    const stuck = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["line/change.cast"]), intervalMs: 10 * MIN }, fActive.io);
    expect(stuck.code).toBe(5);
    expect(stuck.line).toContain("after 30m");
    expect(stuck.line).toContain("no read of the deploy targets for");
  });

  test("target types under pause: push and before_push keep ticking; release, press, and after-held wait", async () => {
    const start = Date.UTC(2026, 11, 24, 15, 0);

    // 1. push target (web): NOT paused by repository pause -> expires at 30m.
    const fPush = harness(() => [{ name: "web", paused: { reason: "rollback", at: start }, history: [] } as any], { start });
    const rPush = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["landing/index.tsx"]), intervalMs: 10 * MIN }, fPush.io);
    expect(rPush.code).toBe(5);
    expect(rPush.line).toContain("web is not live with 42dc509 after 30m");

    // 2. before_push target (convex): NOT paused -> expires at 10m grace.
    const fMerge = harness(() => [{ name: "convex", paused: { reason: "rollback", at: start }, history: [] } as any], { start });
    const rMerge = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["convex/a.ts"]), intervalMs: 5 * MIN }, fMerge.io);
    expect(rMerge.code).toBe(5);
    expect(rMerge.line).toContain("convex is not live with 42dc509 after 10m");

    // 3. release target (mobile, action=send): does NOT send while paused; sends once pause lifts.
    const lift = start + 2 * HOUR;
    const fRel = harness((_tick, now) => [
      { name: "mobile", paused: now < lift ? { reason: "rollback", at: start } : null, history: now >= lift + 10 * MIN ? [dp("dp-200", "live")] : [] } as any,
    ], { start });
    const rRel = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["mobile/app.tsx"]), intervalMs: 10 * MIN }, fRel.io);
    expect(rRel).toEqual({ code: 0, line: "Live: 42dc509 on mobile dp-200." });
    expect(fRel.sends).toEqual([{ targets: ["mobile"], tick: 12 }]); // sent only after 2h lift

    // 4. press/person-sent target (desktop, 1h deadline): paused for 2h, live 20m after lift -> Live.
    const fPress = harness((_tick, now) => [
      { name: "desktop", paused: now < lift ? { reason: "rollback", at: start } : null, history: now >= lift + 20 * MIN ? [dp("dp-201", "live")] : [] } as any,
    ], { start });
    const rPress = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["desktop/main.ts"]), intervalMs: 10 * MIN }, fPress.io);
    expect(rPress).toEqual({ code: 0, line: "Live: 42dc509 on desktop dp-201." });

    // 5. after-held target (after-prod after production): held until production is live, then sent once unpaused.
    const fAfter = harness((_tick, now) => [
      { name: "production", auto_held: now < lift ? { at: start, why: "production is paused" } : null, history: now >= lift + 10 * MIN ? [dp("dp-202", "live")] : [] } as any,
      { name: "after-prod", paused: now < lift ? { reason: "rollback", at: start } : null, history: now >= lift + 20 * MIN ? [dp("dp-203", "live")] : [] } as any,
    ], { start });
    const rAfter = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["backend/a.ts", "post/x.ts"]), intervalMs: 10 * MIN }, fAfter.io);
    expect(rAfter).toEqual({ code: 0, line: "Live: 42dc509 on production dp-202, after-prod dp-203." });
    expect(fAfter.sends).toEqual([{ targets: ["after-prod"], tick: 13 }]); // only after production live at tick 13
  });

  test("resume and unpause never double-count active time and never trigger a premature target deadline", async () => {
    const start = Date.UTC(2026, 11, 24, 15, 0);
    // Phase 1: 10m active -> 4h pause -> lifts at +4h10m -> 5m more active -> CLI re-exec at +4h15m.
    let handedClock: DeployClock | null = null;
    const liftAt = start + 10 * MIN + 4 * HOUR;
    const f1 = harness((_tick, now) => {
      const paused = now >= start + 10 * MIN && now < liftAt;
      return [{ name: "line-flows", auto_held: paused ? { at: start + 10 * MIN, why: "production is paused" } : null, history: [] } as any];
    }, {
      start,
      between: async (place) => {
        if (f1.at() >= liftAt + 5 * MIN) {
          handedClock = structuredClone(place.clock);
          throw new Error("REEXEC");
        }
      },
    });
    await expect(awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["line/change.cast"]), intervalMs: 1 * MIN }, f1.io)).rejects.toThrow("REEXEC");
    expect(handedClock).not.toBeNull();
    expect(handedClock!.elapsed).toEqual({ "line-flows": 10 * MIN });
    expect(handedClock!.since["line-flows"]).toBe(liftAt);
    expect(handedClock!.paused).toBeUndefined();

    // Phase 2a: resumes at liftAt + 5m; goes live at liftAt + 19m (29m total active < 30m deadline) -> must NOT expire prematurely.
    const f2Live = harness((_tick, now) => [
      { name: "line-flows", auto_held: null, history: now >= liftAt + 19 * MIN ? [dp("dp-105", "live")] : [] } as any,
    ], { start: liftAt + 5 * MIN, clock: handedClock });
    expect(await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["line/change.cast"]), intervalMs: 1 * MIN }, f2Live.io))
      .toEqual({ code: 0, line: "Live: 42dc509 on line-flows dp-105." });

    // Phase 2b: same resumed clock, never goes live -> expires strictly at liftAt + 21m (31m total active > 30m, not earlier).
    const f2Stuck = harness(() => [{ name: "line-flows", auto_held: null, history: [] } as any], { start: liftAt + 5 * MIN, clock: handedClock });
    const stuck = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["line/change.cast"]), intervalMs: 1 * MIN }, f2Stuck.io);
    expect(stuck.code).toBe(5);
    expect(stuck.line).toContain("line-flows is not live with 42dc509 after 30m");
    expect(f2Stuck.at()).toBe(liftAt + 21 * MIN);
  });

  test("7-day pause end uses exit code 6 and routes to deploy.cast Still paused with no deploy-failed or send-again follow-up", async () => {
    const start = Date.UTC(2026, 11, 24, 15, 0);
    const f = harness((_tick, now) => [
      { name: "line-flows", auto_held: now >= start + 10 * MIN ? { at: start + 10 * MIN, why: "production is paused" } : null, history: [] } as any,
    ], { start });
    const r = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["line/change.cast"]), intervalMs: 6 * HOUR }, f.io);
    expect(r.code).toBe(6);
    expect(r.line).toContain("This wait has lasted 7 days and production is still paused");
    expect(r.line).toContain("42dc509 is on main");
    expect(r.line).not.toContain("Deploy stuck");
    expect(r.line).not.toContain("Deploy failed");
    expect(f.blocks.length).toBe(1);
    expect(f.blocks[0]).toContain("cast line deploy status");
    expect(f.blocks[0]).not.toMatch(/send (it|them) again|cast deploy|deploy failed/i);
    expect(f.at() - start).toBeGreaterThan(DEPLOY_PAUSE_CAP_MS);

    // deploy.cast routes exit 6 to Still paused (no shared="deploy_failed"/"deploy_stuck") and excludes 6 from Deploy failed.
    const src = fs.readFileSync(path.join(import.meta.dir, "templates", "deploy.cast"), "utf-8");
    const graph = parseWorkflowSource(src);
    const pausedNode = graph.nodes.get("paused");
    expect(pausedNode).toMatchObject({ type: "exit", label: "Still paused", stop: "$wait.output" });
    expect(pausedNode?.shared).toBeUndefined();
    expect(graph.edges.some((e) => e.from === "wait" && e.to === "paused" && e.condition === "outcome = failure and wait.exit_code = 6")).toBe(true);
    const failedEdge = graph.edges.find((e) => e.from === "wait" && e.to === "failed");
    expect(failedEdge?.condition).toContain("wait.exit_code != 6");

    // deployStopOf recognizes deploy__paused so a later live deploy completes the run at Live (deployCarries),
    // while failedDeploysOf, stuckTargetsOf, and restartHint never classify Still paused as a failed or stuck deploy.
    const stoppedRun = {
      status: "failed",
      current_node_id: "deploy__paused",
      task_short_id: "ct-9",
      workflow_slug: "change",
      takes_change: true,
      merge: { sha: SHA },
      fail_reason: `Stopped: ${r.line}`,
      node_statuses: [{ node_id: "deploy__wait", status: "failed" }, { node_id: "deploy__paused", status: "failed" }],
    };
    expect(deployStopOf(stoppedRun)).toBe("deploy");
    expect(failedDeploysOf(stoppedRun.fail_reason)).toEqual([]);
    expect(stuckTargetsOf(stoppedRun.fail_reason)).toEqual([]);
    const hint = restartHint(stoppedRun);
    expect(hint).toContain("it is on main as 42dc509");
    expect(hint).not.toMatch(/send .* again|deploy failed/i);
  });

  test("7-day wording stays truthful when the wait began on red main and had a pause lift once in between", async () => {
    const start = Date.UTC(2026, 11, 24, 15, 0);
    // 6h on red main -> 3d paused -> 2h lifted (still red main) -> paused again across the 7d wall-clock mark.
    const p1Start = start + 6 * HOUR;
    const p1End = p1Start + 3 * 24 * HOUR;
    const p2Start = p1End + 2 * HOUR;
    const f = harness((_tick, now) => {
      const paused = (now >= p1Start && now < p1End) || now >= p2Start;
      return [{ name: "production", auto_held: paused ? { at: now >= p2Start ? p2Start : p1Start, why: "production is paused" } : null, history: [] } as any];
    }, { start });
    f.io.mainCi = async () => ({ state: "failed", red: ["test-backend"] });

    const r = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["backend/a.ts"]), intervalMs: 6 * HOUR }, f.io);
    expect(r.code).toBe(6);
    expect(r.line).toContain("This wait has lasted 7 days and production is still paused");
    expect(r.line).not.toContain("paused for 7");
  });

  test("authoritative productions[].pause=null unpauses immediately even while stale auto_held still says paused", async () => {
    const start = Date.UTC(2026, 11, 24, 15, 0);
    const liftAt = start + 1 * HOUR;
    // Pause lifts at +1h (paused: null), while stale auto_held still says "production is paused" for 10m afterward.
    const f = harness((_tick, now) => {
      const paused = now < liftAt;
      const staleAutoHeld = now < liftAt + 10 * MIN ? { at: start, why: "production is paused" } : null;
      return [{
        name: "line-flows",
        paused: paused ? { reason: "release hold", at: start } : null,
        auto_held: staleAutoHeld,
        history: [],
      } as any];
    }, { start });

    const r = await awaitDeploy({ sha: SHA, base: "main", plan: deployDuties(targets, ["line/change.cast"]), intervalMs: 5 * MIN }, f.io);
    expect(r.code).toBe(5);
    expect(r.line).toContain("Deploy stuck: line-flows is not live with 42dc509 after 30m");
    // Must expire 35m after liftAt (NOT 45m after liftAt — stale auto_held must not add 10m of phantom pause).
    expect(f.at()).toBe(liftAt + 35 * MIN);
  });

  test("deploy.cast station timeout covers 7d pause plus 25h active wait without exceeding 32-bit timer limit", () => {
    const src = fs.readFileSync(path.join(import.meta.dir, "templates", "deploy.cast"), "utf-8");
    const graph = parseWorkflowSource(src);
    const timeoutSec = graph.nodes.get("wait")?.timeout ?? 0;
    expect(timeoutSec * 1000).toBeGreaterThan(DEPLOY_PAUSE_CAP_MS + DEPLOY_WAIT_CAP_MS);
    expect(timeoutSec * 1000).toBeLessThan(2_147_483_647);
  });
});
