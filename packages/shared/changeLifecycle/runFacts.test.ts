import { describe, expect, test } from "bun:test";
import { changeLifecycle, changeRunFacts, changeStageOfNode, storedChangeFacts, type ChangeRunReader, type ChangeRunRow, type StoredChange, type StoredChangeParts } from "./index";
import type { CodeChangeDetail } from "../contracts/codeChange";

const SHA = "a1b2c3d4e5f6";
const at = (id: string, over: Partial<ChangeRunRow> = {}): ChangeRunRow => ({ status: "running", current_node_id: id, node_statuses: [{ node_id: id, status: "running", visits: 1, started_at: 100 }], ...over });
const state = (run: ChangeRunRow, reader?: ChangeRunReader) => { const f = changeRunFacts(run, reader); return f ? `${f.stage}: ${f.state}` : null; };

describe("a run row, station by station", () => {
  test("the landing lease: in line with its place, landing once it holds it", () => {
    expect(changeRunFacts(at("land__ship", { lease_place: { holds: false, since: 50, position: 4 } }))).toMatchObject({ state: "in_line", stage: "land", place: 4, since: 50 });
    expect(state(at("land__ship", { lease_place: { holds: true, since: 50 } }))).toBe("land: landing");
  });

  test("a wait for main to go green is Land's: the change has passed Check", () => {
    expect(["wait_main", "land__wait_main", "ci"].map((id) => changeStageOfNode(id))).toEqual(["land", "land", "check"]);
    expect(state(at("wait_main"))).toBe("land: main_red");
  });

  test("a card is the viewer's only when they can answer it", () => {
    const run = at("decide__decide", { status: "paused", gate_decision_id: "d1", gate_decision_status: "pending" });
    const decision = { holder: { kind: "user" as const, id: "u1" } };
    expect(changeRunFacts(run, { id: "u1", decision })).toMatchObject({ state: "gate", stage: "land", mine: true });
    expect(changeRunFacts(run, { id: "u2", decision, holder: "Sam" })).toMatchObject({ state: "gate", mine: false, who: "Sam" });
    expect(changeRunFacts(run)).toMatchObject({ state: "gate", mine: false, who: null });
  });

  test("a card nobody handed over is not called someone else's: it may be the reader's own", () => {
    const run = at("decide__decide", { status: "paused", gate_decision_id: "d1", gate_decision_status: "pending" });
    const decision = { holder: { kind: "user" as const, id: "u1" } };
    const word = (reader: Parameters<typeof changeRunFacts>[1]) => changeLifecycle({ vehicle: { kind: "branch", name: "b" }, run: changeRunFacts(run, reader) }).now.word;
    expect([{}, { id: "u1" }, { id: "u1", decision: null }].map(word)).toEqual(["waits for approval", "waits for approval", "waits for approval"]);
    expect([{ id: "u1", decision }, { id: "u2", decision }, { id: "u2", holder: "Sam" }].map(word)).toEqual(["your call", "someone's call", "Sam's call"]);
  });

  test("a session sent work back is fixing at the stage that found it, asks while it is blocked, and fixes again once answered", () => {
    const wait = (blocked: boolean) => at("direct_review", { waiting_on_session: { node_id: "direct_revise", since: 7, blocked } });
    expect(changeRunFacts(wait(false))).toMatchObject({ state: "fixing", stage: "check", since: 7 });
    expect(state(wait(true), { ask: { mine: true, open: true } })).toBe("check: asks");
    expect(state(wait(true), { ask: { mine: true, open: false } })).toBe("check: fixing");
  });

  test("Deploy says going out, held for a press, or waiting, from its own line", () => {
    const deploy = (line: string, reader?: ChangeRunReader) => changeRunFacts({ ...at("deploy__wait"), node_statuses: [{ node_id: "deploy__wait", status: "running", started_at: 9, result_preview: line }] }, reader);
    expect(deploy("web: dp-3 sending a1b2c3d (6m of 60m)")?.state).toBe("deploying");
    expect(deploy("waiting on main CI at a1b2c3d (red since 9f8e7d6)")?.state).toBe("deploy_waiting");
    expect(deploy("backend: waiting for a press", { id: "u1" })).toMatchObject({ state: "deploy_held", mine: true });
    expect(deploy("backend: waiting for @release to send it", { id: "u1" })).toMatchObject({ state: "deploy_held", mine: false, who: "@release" });
    expect(deploy("backend: waiting for a press")).toMatchObject({ mine: false });
  });
});

describe("how a run ended", () => {
  const failed = (fail_reason: string, over: Partial<ChangeRunRow> = {}) => ({ ...at("land__ship"), status: "failed", fail_reason, ...over });
  test("a person's stop names them, a session's stop is a session's, a machine's is the machine's", () => {
    expect(changeRunFacts(failed("Cancelled by user (Sam Lee)"))).toMatchObject({ state: "cancelled", who: "Sam Lee", stage: "land" });
    expect(changeRunFacts(failed("Cancelled by user (session jx7abcd): superseded"))).toMatchObject({ state: "cancelled", who: "a session" });
    expect(changeRunFacts(failed("Cancelled by user"))).toMatchObject({ state: "cancelled", who: null });
    expect(changeRunFacts(failed("Stopped: Not merged: dropped", { current_node_id: "drive__dropped" }))).toMatchObject({ state: "cancelled", gave_up: true });
    expect(changeRunFacts(failed("hand jx78d4p at direct_review could not start", { machine_tries: { station: "direct_review" } }))).toMatchObject({ state: "machine_died", resume_at: "direct_review" });
    expect(changeRunFacts(failed("cannot resume on this machine: its checkout /w/x is gone", { stop_station: "pr" }))).toMatchObject({ state: "machine_died", resume_at: null });
  });

  test("a stop at an exit is the stage of the station before it, and resumes where the server says", () => {
    const run: ChangeRunRow = { status: "failed", current_node_id: "noci", stop_station: "pr", fail_reason: "Stopped: CI never reported", node_statuses: [
      { node_id: "merge", status: "failed", visits: 1, started_at: 1, completed_at: 2 }, { node_id: "verdicts", status: "completed", visits: 2, started_at: 3, completed_at: 4 }, { node_id: "noci", status: "failed", started_at: 5, completed_at: 5 }] };
    expect(changeRunFacts(run)).toMatchObject({ state: "stopped", stage: "check", resume_at: "pr" });
  });

  test("a stop is somebody's while a session has it, it restarts or it waits; a settled record, or one a person was handed, is nobody's", () => {
    const by = (owed: ChangeRunRow["owed"], owed_look_at: number | undefined = 9) => changeRunFacts(failed("Stopped: the tests fail", { owed, owed_look_at }))?.owed?.by ?? null;
    const own = { why: "w", step: "session" as const };
    expect([by(own), by({ ...own, asked_at: 1, asked: "c1" }), by({ ...own, step: "takeover", asked_at: 1, asked: "c1" })]).toEqual(["session", "session", "session"]);
    expect([by({ ...own, step: "restart" }), by({ ...own, step: "blocked", handed_at: 1 })]).toEqual(["itself", "blocked"]);
    // Handed to a person, told to nobody, or looked after no more.
    expect([by({ ...own, handed_at: 1 }), by({ ...own, asked_at: 1 }), by(null)]).toEqual([null, null, null]);
    expect(changeRunFacts(failed("Stopped: the tests fail", { owed: own }))?.owed).toBeUndefined();
    // As a feed sends it.
    expect([by({ why: "w", by: "blocked" }), by({ why: "w", by: "nobody" }), by({ why: "w" })]).toEqual(["blocked", null, null]);
    // A person's own stop is over, whatever was owed before it.
    expect(changeRunFacts(failed("Cancelled by user (Sam Lee)", { owed: own, owed_look_at: 9 }))?.owed).toBeUndefined();
  });

  test("a merge switched off or handed over is with the role, never a failure", () => {
    expect(changeRunFacts(failed("Stopped: @release's merge is off: `cast role line @release --merge on` lets its hands merge"))).toMatchObject({ state: "handed", who: "release" });
    const handed: ChangeRunRow = { status: "completed", current_node_id: "handed", node_statuses: [{ node_id: "merge", status: "failed", visits: 1, started_at: 1, result_preview: "Merge is @release's: handed to it. @release's merge is off." }] };
    expect(changeRunFacts(handed)).toMatchObject({ state: "handed", who: "release" });
  });

  test("a deploy that failed out there, and a passing run that landed nothing", () => {
    expect(state(failed("Stopped: dp-3 failed", { current_node_id: "direct_deploy__failed" }))).toBe("deploy: deploy_failed");
    const passed = (id: string): ChangeRunRow => ({ status: "completed", current_node_id: "exit", node_statuses: [{ node_id: id, status: "completed", visits: 1, started_at: 1, completed_at: 2 }] });
    expect(state(passed("review"))).toBeNull();
    expect(state(passed("land__ship"))).toBe("land: landing_unknown");
    expect(state({ ...passed("land__ship"), merge: { sha: SHA } })).toBeNull();
    expect(state(passed("direct_deploy__wait"))).toBe("live: live");
  });
});

describe("a stored change's facts", () => {
  const change: StoredChange = { short_id: "chg-7", branch: "codecast/change-chg-7", started_at: 1 };
  const now = (c: Partial<StoredChange>, parts: StoredChangeParts, reader?: ChangeRunReader) => {
    const l = changeLifecycle(storedChangeFacts({ ...change, ...c }, parts, reader));
    return `${l.now.stage}: ${l.now.word} (${l.now.tone}) ${l.stages.map((s) => s.state).join(" ")}`;
  };
  const hidden = { private: true } as const;
  const pull = { number: 12, state: "open" as const, checks_state: "success", review_decision: "approved" };

  test("reserved, then its run, then landed with nothing read of its deploys", () => {
    expect(now({ started_at: null }, { runs: [], pr: null })).toBe("work: not started (muted) idle idle idle idle idle");
    expect(now({}, { runs: [at("direct_review")], pr: null })).toBe("check: reviewing (yellow) done active idle idle idle");
    expect(now({ landed_at: 5, landed_sha: SHA }, { runs: [], pr: null })).toBe("deploy: on main (muted) done unknown done unknown idle");
    expect(now({ closed_at: 5, started_at: null }, { runs: [], pr: null })).toBe("work: dropped (dim) stopped idle idle idle idle");
  });

  test("the live run speaks before a newer ended one", () => {
    const live = at("direct_check__verify", { created_at: 1 });
    expect(now({}, { runs: [{ ...at("land__ship"), status: "failed", fail_reason: "Stopped: x", created_at: 2 }, live], pr: null })).toStartWith("check: checking");
  });

  test("what the reader may not see reads unknown, never as an older attempt or a pass", () => {
    const old: ChangeRunRow = { ...at("land__ship"), status: "failed", fail_reason: "Stopped: x" };
    expect(now({}, { runs: [hidden], pr: null })).toBe("check: unknown (dim) done unknown idle idle idle");
    expect(now({}, { runs: [hidden, old], pr: null })).toStartWith("check: unknown (dim)");
    expect(now({ pr_number: 12 }, { runs: [], pr: hidden })).toStartWith("check: unknown (dim)");
    expect(now({}, {})).toStartWith("check: unknown (dim)");
  });

  const web = (s: "live" | "waiting") => ({ reach: { state: s, sha: SHA, targets: [{ target: "web", state: s, deploy: null, now: null }] }, reach_read: "read" as const });
  const station = (node_id: string, status = "completed") => ({ node_id, status, visits: 1, started_at: 1, completed_at: 2 });
  const byHand = { landed_at: 5, landed_sha: SHA };

  test("landed by hand after its run gave up at Check: the change is live, and Check was never seen to pass", () => {
    const gaveUp = (fail_reason: string): ChangeRunRow => ({ status: "failed", current_node_id: "checks", fail_reason, node_statuses: [station("checks", "failed")] });
    const card = at("decide__decide", { status: "paused", gate_decision_id: "d1", gate_decision_status: "pending" });
    for (const run of [gaveUp("Stopped: CI never reported"), gaveUp("Cancelled by user (Sam)"), card]) expect(now(byHand, { runs: [run], pr: null, ...web("live") })).toBe("live: live (green) done unknown done done done");
  });

  test("a fix round stopped after its own landing's deploy failed is over once a later deploy carries it live", () => {
    const run: ChangeRunRow = { status: "failed", current_node_id: "checks", fail_reason: "Stopped: red", merge: { sha: SHA }, node_statuses: [station("review"), { ...station("deploy"), started_at: 3 }, { ...station("checks", "failed"), started_at: 5 }] };
    expect(now(byHand, { runs: [run], pr: null, ...web("waiting") })).toStartWith("check: stopped (red)");
    expect(now(byHand, { runs: [run], pr: null, ...web("live") })).toBe("live: live (green) done done done done done");
  });

  test("a run's merge with no landing on the record landed on nobody's main", () => {
    const run: ChangeRunRow = { status: "completed", current_node_id: "exit", merge: { sha: SHA }, node_statuses: [station("review"), station("merge")] };
    expect(now({ pr_number: 12 }, { runs: [run], pr: { ...pull, state: "merged", merged_at: 4, merge_commit_sha: SHA }, reach: null, reach_read: "read", deploys: false })).toBe("land: landing unknown (dim) done done unknown idle idle");
    expect(now({}, { runs: [run], pr: null, reach_read: "read", deploys: false })).toBe("land: landing unknown (dim) done done unknown idle idle");
    // Nor is an older attempt's merge a landing of the one after it.
    expect(now({}, { runs: [{ ...at("direct_review"), created_at: 2 }, { ...run, created_at: 1 }], pr: null })).toBe("check: reviewing (yellow) done active idle idle idle");
  });

  test("Check passed only where a run got past it: a run cancelled at its start says nothing of a landing by hand", () => {
    const cancelled: ChangeRunRow = { status: "failed", fail_reason: "Cancelled by user (Sam)", node_statuses: [], created_at: 9 };
    const landedIt: ChangeRunRow = { status: "completed", current_node_id: "exit", merge: { sha: SHA }, node_statuses: [station("review"), station("merge")], created_at: 1 };
    expect(now(byHand, { runs: [cancelled], pr: null, ...web("live") })).toBe("live: live (green) done unknown done done done");
    // A later attempt that never started takes nothing from what the run that landed it checked.
    expect(now(byHand, { runs: [cancelled, landedIt], pr: null, ...web("live") })).toBe("live: live (green) done done done done done");
  });

  test("a run that finished and landed nothing leaves it unknown, never \"nothing yet\"", () => {
    const run: ChangeRunRow = { status: "completed", current_node_id: "exit", node_statuses: [station("review")] };
    expect(now({}, { runs: [run], pr: null })).toBe("check: unknown (dim) done unknown idle idle idle");
  });

  test("a run the reader may not see is never a reason to hand them its review or its landing", () => {
    const by = (over: object, runs: StoredChangeParts["runs"] = [hidden]) => now({ pr_number: 12 }, { runs, pr: { ...pull, ...over } });
    expect(by({})).toBe("land: unknown (dim) done done unknown idle idle");
    expect(by({ review_decision: "review_required" })).toBe("check: unknown (dim) done unknown idle idle idle");
    expect(by({ checks_state: "none", review_decision: undefined })).toBe("check: unknown (dim) done unknown idle idle idle");
    // What the pull request itself says still stands, and so does a live run they can see: a change has one at most.
    expect(by({ checks_state: "failure" })).toStartWith("check: checks failed (red)");
    expect(by({}, [hidden, at("land__ship", { lease_place: { holds: true, since: 1 } })])).toStartWith("land: landing (yellow)");
    const l = changeLifecycle(storedChangeFacts({ ...change, pr_number: 12 }, { runs: [hidden], pr: pull }));
    expect(l.stages[2].line).toBe("You can't read this");
    // One that has ended holds nothing: the pull request is as ready as it says.
    expect(by({}, [{ ...hidden, live: true }])).toBe("land: unknown (dim) done done unknown idle idle");
    expect(by({}, [{ ...hidden, live: false }])).toStartWith("land: ready to land (blue)");
  });

  test("before its first run and its pull request, the sessions on it say where it is", () => {
    const on = (state: "working" | "idle" | "finished", more: object = {}) => ({ runs: [], pr: null, writers: [{ conversation_id: "s1", title: "Fix the stop", state }], ...more });
    expect(now({}, on("working"))).toBe("work: editing (yellow) active idle idle idle idle");
    expect(now({}, on("idle"))).toBe("work: between turns (muted) waiting idle idle idle idle");
    // Nobody is at it any more, or nothing says a run is not: nobody can say.
    expect(now({}, on("finished"))).toStartWith("check: unknown (dim)");
    expect(now({}, on("working", { runs: undefined }))).toStartWith("check: unknown (dim)");
    expect(now({}, on("idle", { runs: [hidden] }))).toStartWith("check: unknown (dim)");
  });

  test("with no run its pull request says where it is", () => {
    expect(now({ pr_number: 12 }, { runs: [], pr: pull })).toStartWith("land: ready to land (blue)");
    expect(now({ pr_number: 12 }, { runs: [], pr: { ...pull, state: "closed" } })).toStartWith("check: closed (dim)");
    // Closing it ends no change, so a run the reader may not see can still be at it, and only a Drop reads as dropped.
    expect(now({ pr_number: 12 }, { runs: [hidden], pr: { ...pull, state: "closed" } })).toBe("check: unknown (dim) done unknown idle idle idle");
    expect(now({ pr_number: 12, closed_at: 9 }, { runs: [hidden], pr: { ...pull, state: "closed" } })).toStartWith("check: dropped (dim)");
    // Merged, and no landing on the record: into another branch, or not heard yet.
    expect(now({ pr_number: 12 }, { runs: [], pr: { ...pull, state: "merged", merged_at: 4, merge_commit_sha: SHA } })).toBe("land: landing unknown (dim) done done unknown idle idle");
    expect(now({ pr_number: 12, landed_at: 5, landed_sha: SHA }, { runs: [], pr: pull, reach: null, reach_read: "read" })).toBe("land: landed (green) done done done skipped skipped");
  });

  test("a direct run's own CI and review are its Check line", () => {
    const l = changeLifecycle(storedChangeFacts({ ...change, landed_at: 5, landed_sha: SHA }, { runs: [at("direct_deploy__wait", { ci_verdict: { green: true }, review_verdict: { verdict: "ship" } })], pr: null, reach_read: "loading" }));
    expect([l.stages[1].line, l.stages[2].line]).toEqual(["CI passed · review passed", "Pushed to main as a1b2c3d"]);
  });

  test("a review's findings the run fixed are fixed, and never still asked for", () => {
    const step = (node_id: string, completed_at?: number) => ({ node_id, status: completed_at ? "completed" : "running", started_at: 1, completed_at });
    const check = (node: string, steps: ReturnType<typeof step>[], over: Partial<ChangeRunRow> = {}, on = {}) =>
      changeLifecycle(storedChangeFacts({ ...change, ...on }, { runs: [at(node, { ci_verdict: { green: true }, review_verdict: { verdict: "changes" }, node_statuses: steps, ...over })], pr: null, reach_read: "loading" })).stages[1];
    const fixed = [step("direct_review", 3), step("direct_revise", 5), step("direct_ci", 6)];
    expect(check("land__ship", [...fixed, step("land__ship")])).toMatchObject({ state: "done", line: "CI passed · findings fixed" });
    expect(check("direct_deploy__wait", fixed, {}, { landed_at: 7, landed_sha: SHA })).toMatchObject({ state: "done", line: "CI passed · findings fixed" });
    // Landed over the findings, or asked for again after the last fix.
    expect(check("direct_deploy__wait", [step("direct_review", 3)], {}, { landed_at: 7, landed_sha: SHA }).line).toBe("CI passed · review asked for changes");
    expect(check("land__ship", [...fixed, step("direct_review", 8)]).line).toBe("CI passed · review asked for changes");
  });

  test("what get returns is what it reads, with its open card saying whose turn it is", () => {
    const run = { ...at("direct_review"), _id: "r1", user_id: "u1", created_at: 1, updated_at: 2, node_statuses: [], fail_reason: undefined };
    const detail = (over: Partial<CodeChangeDetail["runs"][number]>): CodeChangeDetail => ({
      _id: "c1", short_id: "chg-7", user_id: "u1", workspace: "user:u1", title: "t", title_source: "writer", source: "session", branch: "codecast/change-chg-7", started_at: 1, created_at: 1, updated_at: 1,
      task: null, owner: null, writer: null, asked_by: null, writers: [], pr: null, runs: [{ ...run, current_node_id: "direct_review", ...over } as CodeChangeDetail["runs"][number]], notes: [], findings: [],
      decision: { _id: "d1", short_id: "sd-1", question: "q", status: "pending", options: [], asked_user_ids: ["u1"], created_at: 1 }, reach: null, reach_read: "none", deploys: false, commits: [], later: [],
    });
    const word = (d: CodeChangeDetail, id: string | null) => changeLifecycle(storedChangeFacts(d, d, { id })).now.word;
    const gate = detail({ status: "paused", gate_decision_id: "d1", gate_decision_status: "pending" });
    const blocked = detail({ waiting_on_session: { node_id: "direct_revise", since: 1, blocked: true } });
    expect([word(gate, "u1"), word(gate, "u2"), word(gate, null), word(blocked, "u1"), word(blocked, "u2")]).toEqual(["your call", "someone's call", "someone's call", "asks you", "asks a person"]);
  });

  test("a pass names its folder and how much it holds, without a private writer's files", () => {
    expect(storedChangeFacts({ short_id: "chg-9", checkout_key: "dev1:/Users/x/app", branch: "codecast/change-chg-9" }, { runs: [], writers: [{ conversation_id: "c1", path_count: 3 }, hidden] }).vehicle)
      .toEqual({ kind: "pass", folder: "/Users/x/app", sessions: 2, files: 3 });
  });
});
