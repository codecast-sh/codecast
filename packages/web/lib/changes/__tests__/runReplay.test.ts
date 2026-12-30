import { describe, expect, test } from "bun:test";
import { changeLifecycle, changeRunFacts, storedChangeFacts, type ChangeRunRow, type Lifecycle, type StoredChange, type StoredChangeParts } from "@codecast/shared/changeLifecycle";
import type { DeployReach, ReachState } from "@codecast/shared/contracts/deployReach";
import { journeyOf, type Journey, type JourneyViewer } from "../../ship/journey";
import { landedSha } from "../../ship/runRecord";
import { at, end, replay, scenarios, stoppedAt, type ReplayedRun } from "../../ship/__tests__/replayReports";
import { appPool, flowBySlug } from "../../line/flowPool";
import { runFactsOf } from "../runFacts";

// A stored change read from the real runner's progress reports (personalReports.json, merged as the server merges them):
// the personal Ship goes straight to main with no pull request, so nothing but its run and its landing says where it is.
const personal = flowBySlug(appPool(), "personal") as any;
const journey = (run: ReplayedRun, viewer: JourneyViewer | null = null): Journey => journeyOf(personal, run as any, [], viewer);
const record: StoredChange = { short_id: "chg-7", branch: "codecast/personal-chg-7", started_at: 1 };
/** As the server alone reads it, with the landing its run recorded written on the change. */
const stored = (run: ReplayedRun, parts: StoredChangeParts = {}): Lifecycle => {
  const sha = landedSha(run);
  return changeLifecycle(storedChangeFacts({ ...record, ...(sha ? { landed_at: 5, landed_sha: sha } : {}) }, { runs: [run as unknown as ChangeRunRow], pr: null, ...parts }));
};
/** As a page with the flow's graph reads it. */
const paged = (run: ReplayedRun, viewer: JourneyViewer | null = null, read = journey(run, viewer)): Lifecycle => changeLifecycle({
  ...storedChangeFacts({ ...record, ...(landedSha(run) ? { landed_at: 5, landed_sha: landedSha(run)! } : {}) }, { runs: [run as unknown as ChangeRunRow], pr: null }),
  run: runFactsOf(read, run as unknown as ChangeRunRow, viewer),
});
const now = (l: Lifecycle) => `${l.now.stage}: ${l.now.word} (${l.now.tone})`;
const track = (l: Lifecycle) => l.stages.map((s) => s.state).join(" ");
/** What a whole recorded run reads as, each time it changes. */
const story = (name: string) => replay(name).map((m) => now(stored(m.run))).filter((w, i, all) => w !== all[i - 1]);

describe("a change that goes straight to main, as its run reports", () => {
  test("a passing run, all the way", () => {
    expect(story("a passing check and a ship verdict land on origin's main")).toEqual([
      "work: starting (yellow)", "check: checking (yellow)", "check: reviewing (yellow)", "land: landing (yellow)",
      "deploy: not live yet (muted)", "deploy: deploying (yellow)", "deploy: not live yet (muted)", "live: live (green)",
    ]);
    expect(track(stored(end(replay("a passing check and a ship verdict land on origin's main"))))).toBe("done done done done done");
  });

  test("findings go back to the session and come round again", () => {
    expect(story("a red check goes back to the session as one brief").slice(0, 6)).toEqual([
      "work: starting (yellow)", "check: checking (yellow)", "check: reviewing (yellow)", "check: fixing (orange)", "check: checking (yellow)", "check: reviewing (yellow)",
    ]);
    const conflict = replay("a change that conflicts with main goes back");
    expect(now(stored(at(conflict, { node: "fix_conflict", status: "running" })))).toBe("land: fixing (orange)");
  });

  test("a failed deploy is fixed at Deploy, then its fix is checked and lands with the first landing still passed", () => {
    const moments = replay("a failed deploy goes back to the session to fix the script");
    const fixing = stored(at(moments, { node: "deploy_fix", status: "running" }));
    expect([now(fixing), track(fixing)]).toEqual(["deploy: fixing (orange)", "done done done back idle"]);
    const again = stored(at(moments, { node: "checks", status: "running" }, 1));
    expect([now(again), track(again)]).toEqual(["check: checking (yellow)", "done active done idle idle"]);
    expect(now(stored(at(moments, { node: "land", status: "running" }, 1)))).toBe("land: landing (yellow)");
  });

  test("each end reads as what is known of it", () => {
    const ends = Object.fromEntries(scenarios().map((name) => { const run = end(replay(name)); return [run.current_node_id!, now(stored(run, { reach_read: "read" }))]; }));
    expect(ends).toEqual({
      exit: "live: live (green)",
      nodeploy: "land: landed (green)",
      // Deployed, and nobody saw the landed commit running: never live, never landed for good.
      unverified: "deploy: on main (muted)",
      unknown: "land: landing unknown (dim)", unknown_cut: "land: landing unknown (dim)",
      rejected: "check: stopped (red)", checkless: "check: stopped (red)", unreviewed: "check: stopped (red)",
      moving: "land: stopped (red)", unlanded: "land: stopped (red)", cutlanded: "land: stopped (red)", unpushed_fix: "land: stopped (red)",
      gone: "land: stopped (red)", unrecorded: "deploy: stopped (red)", deploy_fix: "deploy: stopped (red)", moved_after: "deploy: stopped (red)",
      moved_before: "deploy: stopped (red)", unpushed: "deploy: stopped (red)", unchecked: "deploy: stopped (red)",
    });
  });

  test("a run that found nothing to deploy says so, and finishes the change only once its reach was read", () => {
    const run = scenarios().map((name) => end(replay(name))).find((r) => r.current_node_id === "nodeploy")!;
    expect([now(stored(run)), stored(run).stages[3].line]).toEqual(["deploy: on main (muted)", "Its run found nothing to deploy"]);
    // The same end by way of "Left for you": the deploy is a person's to send, so the change waits on them.
    const left = scenarios().map((name) => end(replay(name))).flatMap((r) => r.node_statuses).find((n) => n.node_id === "left" && n.status === "completed")!;
    const waits = { ...run, node_statuses: run.node_statuses.flatMap((n) => (n.node_id === "nodeploy" ? [left, n] : [n])) };
    for (const l of [stored(waits), stored(waits, { reach_read: "read" }), paged(waits)]) expect([now(l), track(l), l.stages[3].line]).toEqual(["deploy: deploy held (muted)", "done done done waiting idle", left.result_preview!]);
  });

  test("a person's stop reads as theirs at any station; one its machine ended says so", () => {
    const checking = at(replay("a red check goes back to the session as one brief"), { node: "checks", status: "running" });
    expect(now(stored(stoppedAt(checking)))).toBe("check: stopped by someone (muted)");
    expect(now(stored({ ...stoppedAt(checking), fail_reason: "Cancelled by user (Sam)" }))).toBe("check: stopped by Sam (muted)");
    const died = stored({ ...stoppedAt(checking), fail_reason: "No runner started it: a machine took the run and never started" });
    expect([now(died), died.now.detail]).toEqual(["check: stopped (red)", "its machine died"]);
  });

  test("in line for the landing", () => {
    const landing = at(replay("a passing check and a ship verdict land"), { node: "land", status: "running" });
    expect(now(stored({ ...landing, lease_place: { holds: false, since: 1, position: 2 } } as any))).toBe("land: in line (muted)");
  });
});

describe("no moment of any recorded run claims more than its journey", () => {
  // One of each shape the recordings hold: where the run stands and what each station said so far. Read once.
  const shape = (r: ReplayedRun) => JSON.stringify([r.status, r.current_node_id, r.fail_reason?.slice(0, 40), !!r.waiting_on_session, !!r.merge, r.node_statuses.map((n) => [n.node_id, n.status, n.visits])]);
  const every = [...new Map(scenarios().flatMap((name) => replay(name).map((m) => [shape(m.run), m.run] as const))).values()].map((run) => ({ run, journey: journey(run) }));

  test("green only once the run ended live or landed with nothing to deploy; Land passed only with a landing", () => {
    expect(every.length).toBeGreaterThan(100);
    for (const { run, journey: j } of every) {
      const l = stored(run);
      if (l.now.tone === "green") expect([run.status, ["live", "merged"].includes(j.now.kind)]).toEqual(["completed", true]);
      if (j.now.kind === "live") expect(l.now.word).toBe("live");
      if (l.stages[2].state === "done") expect(landedSha(run)).toBeTruthy();
    }
  });

  test("it is with the session or stopped exactly when the journey says so, with and without the graph", () => {
    for (const { run, journey: j } of every) {
      const kind = j.now.kind;
      for (const l of [stored(run), paged(run, null, j)]) {
        expect([kind, l.now.word === "fixing"]).toEqual([kind, kind === "session"]);
        expect([kind, l.now.tone === "red" || l.now.word === "landing unknown"]).toEqual([kind, kind === "stopped" || kind === "failed"]);
      }
    }
  });

  test("while deploys are still being read a landed change is on main, never green and never touching nothing", () => {
    const run = end(replay("a passing check and a ship verdict land"));
    const l = stored(run, { reach_read: "loading" });
    expect([now(l), track(l), l.stages[3].line]).toEqual(["deploy: on main (muted)", "done done done unknown idle", "Reading its deploys"]);
    const reach = (state: ReachState): DeployReach => ({ state, sha: landedSha(run), targets: [{ target: "web", state, deploy: null, now: null }] });
    const by = (state: ReachState) => now(stored(run, { reach: reach(state), reach_read: "read" }));
    // Once its deploys are read they speak, whatever the run saw when it ended.
    expect([by("live"), by("waiting"), by("rolled_back"), by("failed")]).toEqual(["live: live (green)", "deploy: not live yet (muted)", "live: rolled back (orange)", "deploy: deploy failed (red)"]);
  });
});

describe("what the graph adds", () => {
  test("the station its stop resumes at, and its reason, with no other word changed", () => {
    const run = end(replay("r8f: a Land its station cuts off during the catch-up says the change landed, and resuming it finishes and deploys (run 1)"));
    expect(paged(run).now.action).toBe("resume");
    expect(runFactsOf(journey(run), run as any)?.resume_at).toBe("land");
    expect(paged(end(replay("a rejection ends the run at Rejected"))).stages[1].line).toStartWith("The reviewer rejected the change");
  });

  test("an answered question ends the wait on a person", () => {
    const brief = at(replay("a red check goes back to the session as one brief"), { node: "brief", status: "running" });
    const blocked = { ...brief, waiting_on_session: { node_id: "brief", since: 1, note: "", blocked: true } };
    const ask = (mine: boolean, open: boolean) => ({ id: "u1", ask: { id: "d", short_id: null, question: "", mine, open } });
    expect([now(paged(blocked, ask(true, true))), now(paged(blocked, ask(false, true))), now(paged(blocked, ask(true, false)))]).toEqual(["check: asks you (blue)", "check: asks a person (muted)", "check: fixing (orange)"]);
  });
});

describe("the change flow's stations", () => {
  const stations = (flowBySlug(appPool(), "change") as any).nodes.filter((n: any) => !["start", "exit"].includes(n.type) && !n.segment_exit && !n.segment_entry).map((n: any) => n.id) as string[];
  const doing = (id: string) => { const f = changeRunFacts({ status: "running", current_node_id: id, node_statuses: [{ node_id: id, status: "running", visits: 1, started_at: 1 }] })!; return `${f.stage}: ${f.state}`; };
  test("both of its paths, and codecast's own, read as what the run is doing", () => {
    const got = Object.fromEntries([...stations, "direct_checks", "direct_typecheck", "local_ci", "checks_fix"].map((id) => [id, doing(id)]));
    expect(got).toMatchObject({
      pr: "check: checking", checks: "check: checking", ci: "check: checking", review: "check: reviewing", verdicts: "check: reviewing",
      wait_main: "land: main_red", merge: "land: landing", brief: "check: fixing", ci_conflict: "check: fixing", fix_conflict: "land: fixing",
      direct_check__verify: "check: checking", direct_review: "check: reviewing", direct_fix: "check: fixing", direct_revise: "check: fixing", direct_ci_red: "check: fixing", direct_conflict: "land: fixing",
      land__rebase: "land: landing", land__ship: "land: landing", deploy__wait: "deploy: deploy_waiting", direct_deploy__wait: "deploy: deploy_waiting",
      direct_checks: "check: checking", direct_typecheck: "check: checking", local_ci: "check: checking", checks_fix: "check: fixing",
    });
    const moving = new Set(["checking", "reviewing", "fixing", "landing", "main_red", "deploy_waiting"]);
    expect(Object.entries(got).filter(([, s]) => !moving.has(s.split(": ")[1]))).toEqual([]);
  });
});
