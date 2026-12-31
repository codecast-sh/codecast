import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CHANGE_RUN_STATES, changeLifecycle, lifecycleSettled, nowElapsed, type ChangeFacts, type ChangeRunFacts, type ChangeRunState, type Lifecycle } from "./index";
import type { DeployReach, ReachState } from "../contracts/deployReach";

const vehicle = { kind: "branch" as const, name: "codecast/change-chg-7" };
const landed = { state: "landed" as const, sha: "a1b2c3d4e5", how: "pushed" as const };
const reach = (state: ReachState): DeployReach => ({ state, sha: "a1b2c3d4e5", targets: [{ target: "web", state, deploy: null, now: null }] });
const run = (state: ChangeRunState, over: Partial<ChangeRunFacts> = {}): ChangeRunFacts => ({ state, stage: "check", live: true, ...over });
const said = (l: Lifecycle) => [l.now.stage, l.now.word, l.now.tone, l.now.action ?? null] as const;
const read = (f: Omit<ChangeFacts, "vehicle">) => changeLifecycle({ vehicle, ...f });
const track = (l: Lifecycle) => l.stages.map((s) => s.state).join(" ");

/** CH2's table, row by row in its order: the facts that put a change there, and what it reads as. */
const TABLE: ReadonlyArray<{ row: string; facts: Omit<ChangeFacts, "vehicle">; reads: ReturnType<typeof said> }> = [
  { row: "reserved, no run yet", facts: { run: run("not_started", { stage: "work", live: false }) }, reads: ["work", "not started", "muted", null] },
  { row: "run starting", facts: { run: run("starting") }, reads: ["work", "starting", "yellow", null] },
  { row: "check, Local CI or CI running", facts: { run: run("checking") }, reads: ["check", "checking", "yellow", null] },
  { row: "review running", facts: { run: run("reviewing") }, reads: ["check", "reviewing", "yellow", null] },
  { row: "the session is fixing what was found", facts: { run: run("fixing", { stage: "land" }) }, reads: ["land", "fixing", "orange", "session"] },
  { row: "the session is blocked and asks you", facts: { run: run("asks", { mine: true }) }, reads: ["check", "asks you", "blue", "answer"] },
  { row: "the session is blocked and asks someone else", facts: { run: run("asks", { who: "Sam" }) }, reads: ["check", "asks Sam", "muted", null] },
  { row: "a card you can answer", facts: { run: run("gate", { mine: true }) }, reads: ["land", "your call", "blue", "answer"] },
  { row: "a card someone else answers", facts: { run: run("gate", { who: "Sam" }) }, reads: ["land", "Sam's call", "muted", null] },
  { row: "a card this reader does not hold", facts: { run: run("gate", { unheard: true }) }, reads: ["land", "waits for approval", "muted", null] },
  { row: "landing", facts: { run: run("landing") }, reads: ["land", "landing", "yellow", null] },
  { row: "in line behind other landings", facts: { run: run("in_line", { place: 3 }) }, reads: ["land", "in line", "muted", null] },
  { row: "held while main is red", facts: { run: run("main_red") }, reads: ["land", "main is red", "muted", "main_run"] },
  { row: "the merge is off, or handed to a role", facts: { run: run("handed", { who: "release", live: false }) }, reads: ["land", "with @release", "muted", "role"] },
  { row: "the landing could not be confirmed", facts: { run: run("landing_unknown", { live: false }) }, reads: ["land", "landing unknown", "dim", "attempt"] },
  { row: "stopped, and nobody has it: it can resume where it stopped", facts: { run: run("stopped", { live: false, resume_at: "pr" }) }, reads: ["check", "stopped", "red", "resume"] },
  { row: "stopped, and nobody has it: it has to run again", facts: { run: run("stopped", { live: false, stage: "land" }) }, reads: ["land", "stopped", "red", "ship_again"] },
  { row: "stopped, and a session has it", facts: { run: run("stopped", { live: false, resume_at: "pr", owed: { by: "session", why: "A new session has it" } }) }, reads: ["check", "stopped", "orange", "resume"] },
  { row: "stopped, and it waits for something or restarts by itself", facts: { run: run("stopped", { live: false, stage: "land", owed: { by: "blocked", why: "Waits for ct-7" } }) }, reads: ["land", "stopped", "muted", "ship_again"] },
  { row: "stopped by a person", facts: { run: run("cancelled", { live: false, who: "Sam" }) }, reads: ["check", "stopped by Sam", "muted", "ship_again"] },
  { row: "whoever drove its run gave it up", facts: { run: run("cancelled", { live: false, gave_up: true }) }, reads: ["check", "given up", "muted", "ship_again"] },
  { row: "on main, the deploy is held for a person", facts: { land: landed, reach: reach("waiting"), run: run("deploy_held", { mine: true }) }, reads: ["deploy", "deploy held", "blue", "press_deploy"] },
  { row: "on main, waiting for a deploy", facts: { land: landed, reach: reach("waiting"), run: run("deploy_waiting") }, reads: ["deploy", "not live yet", "muted", null] },
  { row: "deploying", facts: { land: landed, reach: reach("going_out"), run: run("deploying") }, reads: ["deploy", "deploying", "yellow", null] },
  { row: "the deploy failed", facts: { land: landed, reach: reach("failed"), run: run("deploy_failed", { live: false }) }, reads: ["deploy", "deploy failed", "red", "deploy"] },
  { row: "a target went back", facts: { land: landed, reach: reach("rolled_back"), run: run("live", { live: false }) }, reads: ["live", "rolled back", "orange", "deploy"] },
  { row: "live on every target", facts: { land: landed, reach: reach("live"), run: run("live", { live: false }) }, reads: ["live", "live", "green", null] },
  { row: "landed, nothing deploys it", facts: { land: landed, reach: null, reach_read: "read" }, reads: ["land", "landed", "green", null] },
  { row: "live or landed, then reverted", facts: { land: landed, reach: reach("live"), reverted: { at: 1, sha: "9f8e7d6c5b" } }, reads: ["live", "reverted", "orange", "revert"] },
  { row: "dropped", facts: { closed: { at: 1, reason: "dropped" }, run: run("reviewing") }, reads: ["check", "dropped", "dim", null] },
  { row: "none of the facts are readable", facts: { unread: { check: "unreadable" } }, reads: ["check", "unknown", "dim", null] },
];

describe("CH2's run-state table", () => {
  for (const t of TABLE) test(t.row, () => expect(said(read(t.facts))).toEqual([...t.reads]));

  test("the doc's table and this one hold the same rows, words and tones", () => {
    const doc = readFileSync(new URL("../../../docs/architecture/changes.md", import.meta.url), "utf8");
    const rows = doc.slice(doc.indexOf("| Run state |")).split("\n\n")[0].split("\n").slice(2).map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));
    expect(rows.map((r) => r[0])).toEqual(TABLE.map((t) => t.row));
    const words = (w: string) => w.replace("`<name>`", "Sam").replace("`<role>`", "release").replace(/^stopped, .*/, "stopped");
    expect(rows.map((r) => [words(r[2]), r[3]])).toEqual(TABLE.map((t) => [t.reads[1], t.reads[2]]));
  });

  test("a stop says who has it, or what it waits for, before why it stopped", () => {
    const detail = (state: ChangeRunState, owed?: ChangeRunFacts["owed"]) => read({ run: run(state, { live: false, owed }) }).now.detail;
    expect([undefined, { by: "session", why: "x" }, { by: "itself", why: "x" }, { by: "blocked", why: "Waits for ct-7, sd-9" }].map((o) => detail("machine_died", o as ChangeRunFacts["owed"])))
      .toEqual(["its machine died", "a session has it", "restarts by itself", "waits for ct-7, sd-9"]);
    expect(detail("stopped")).toBeNull();
  });

  test("every run state has a row, so a new one cannot ship without its word", () => {
    const covered = new Set(TABLE.map((t) => t.facts.run?.state));
    const elsewhere: ChangeRunState[] = ["machine_died", "deployed_unseen", "nothing_deploys"];
    expect(CHANGE_RUN_STATES.filter((s) => !covered.has(s))).toEqual(elsewhere);
    expect(said(read({ run: run("machine_died", { live: false, resume_at: "checks" }) }))).toEqual(["check", "stopped", "red", "resume"]);
    expect(said(read({ land: landed, run: run("deployed_unseen", { live: false }) }))).toEqual(["deploy", "on main", "muted", null]);
    expect(said(read({ land: landed, reach_read: "read", run: run("nothing_deploys", { live: false }) }))).toEqual(["land", "landed", "green", null]);
  });
});

describe("what is not known", () => {
  test("a landing whose reach was not read is on main, its Deploy unknown for the cause that holds, and never green", () => {
    const cases = { loading: "Reading its deploys", unreadable: "You can't read its deploys", none: "Nobody recorded its deploys" } as const;
    for (const [reach_read, line] of Object.entries(cases)) {
      const l = read({ land: landed, reach_read: reach_read as keyof typeof cases });
      expect([l.now.word, l.now.tone, track(l), l.stages[3].line]).toEqual(["on main", "muted", "done done done unknown idle", line]);
    }
    // A caller that says nothing of the reach has not read it.
    expect(read({ land: landed }).now.word).toBe("on main");
    expect(read({ land: landed, reach: null }).now.tone).not.toBe("green");
  });

  test("a run's word that nothing deploys it finishes nothing until its reach was read", () => {
    for (const reach_read of ["none", "unreadable"] as const) {
      const l = read({ land: landed, reach_read, run: run("nothing_deploys", { live: false }) });
      expect([l.now.word, l.now.tone, track(l), l.stages[3].line]).toEqual(["on main", "muted", "done done done unknown idle", "Its run found nothing to deploy"]);
    }
  });

  test("commits nobody pushed say nothing of a change whose run was not read: it may be shipping", () => {
    const work = { writers: [], uncommitted: 0, ahead: 2, pushed: false } as unknown as ChangeFacts["work"];
    expect(said(read({ work }))).toEqual(["work", "not shipped", "muted", null]);
    expect(said(read({ work, unread: { land: "unreadable" } }))).toEqual(["check", "unknown", "dim", null]);
  });

  test("a stage nothing speaks for is not passed, even on a live change", () => {
    const l = read({ land: landed, reach: reach("live"), unread: { check: "none" } });
    expect([track(l), l.stages[1].line]).toEqual(["done unknown done done done", "Nobody recorded this"]);
  });

  test("a run that ended at Live or Landed with no landing to show has a landing nobody confirmed", () => {
    for (const state of ["live", "deployed_unseen", "nothing_deploys"] as const) expect(said(read({ run: run(state, { live: false }) }))).toEqual(["land", "landing unknown", "dim", "attempt"]);
    expect(read({ run: run("deploy_held", { live: false }) }).now.word).toBe("landing unknown");
    // One still waiting at Deploy without it is landing as far as anyone can say, and one stopped there stopped at Land.
    expect(track(read({ run: run("deploying", { stage: "deploy" }) }))).toBe("done done active idle idle");
    expect(track(read({ run: run("stopped", { stage: "deploy", live: false }) }))).toBe("done done failed idle idle");
  });

  test("whose turn it is stays unnamed when nobody named them", () => {
    const words = (["asks", "gate", "handed", "cancelled"] as const).map((s) => read({ run: run(s) }).now.word);
    expect(words).toEqual(["asks a person", "someone's call", "with a person", "stopped by someone"]);
  });
});

describe("which fact speaks", () => {
  const pr = { ci: "success" as const, review: "approved" as const };
  test("a run in flight outranks its pull request; a landing and a drop outrank the run", () => {
    expect(read({ check: pr, run: run("fixing") }).now.word).toBe("fixing");
    expect(read({ check: pr, land: landed, reach: reach("live"), run: run("stopped", { live: false, stage: "deploy" }) }).now.word).toBe("live");
    expect(read({ check: pr, closed: { at: 1, reason: "dropped" }, land: landed, reach: reach("live") }).now.word).toBe("live");
    // A pull request someone closed does not end a run still at it.
    expect(read({ check: pr, closed: { at: 1 }, run: run("reviewing") }).now.word).toBe("reviewing");
    expect(read({ check: pr, closed: { at: 1 }, run: run("stopped", { live: false }) }).now.word).toBe("closed");
  });

  test("a landed change back in its run's round shows the round, with Land still passed", () => {
    expect(track(read({ land: landed, reach: reach("failed"), run: run("fixing", { stage: "deploy" }) }))).toBe("done done done back idle");
    expect(track(read({ land: landed, reach: reach("failed"), run: run("checking", { landed: true }) }))).toBe("done active done idle idle");
  });

  test("a landed change reads its reach, never the round of a run that did not land it", () => {
    const left = [run("stopped", { live: false }), run("cancelled", { live: false, who: "Sam" }), run("machine_died", { live: false }), run("gate"), run("fixing"), run("stopped", { live: false, stage: "land" })];
    const word = (r: ChangeRunFacts, f: Partial<ChangeFacts>) => { const l = read({ land: landed, run: r, ...f }); return [l.now.word, track(l)]; };
    for (const r of left) {
      expect(word(r, { reach: reach("live") })).toEqual(["live", "done done done done done"]);
      expect(word(r, { reach: reach("waiting") })).toEqual(["not live yet", "done done done waiting idle"]);
      expect(word(r, {})).toEqual(["on main", "done done done unknown idle"]);
      expect(word(r, { reach_read: "read" })).toEqual(["landed", "done done done skipped skipped"]);
    }
  });

  test("the round of the run that landed it holds until a deploy has the change again", () => {
    for (const r of [run("stopped", { live: false, landed: true }), run("fixing", { landed: true })]) {
      const by = (state: ReachState) => read({ land: landed, reach: reach(state), run: r }).now.word;
      expect([by("failed"), by("queued"), by("going_out"), by("live")]).toEqual([r.live ? "fixing" : "stopped", "deploy queued", "deploying", "live"]);
    }
  });

  test("a run that says it landed is never one to ship again from", () => {
    for (const state of ["stopped", "cancelled"] as const) expect(read({ land: { state: "unknown" }, run: run(state, { live: false, stage: "land", landed: true }) }).now.action).toBe("attempt");
  });

  test("on main with no deploy yet: a stop at Deploy shows, offers the attempt and never another ship; a cancelled run does not hold its deploy", () => {
    const at = (state: ChangeRunState) => said(read({ land: landed, reach: reach("waiting"), run: run(state, { live: false, stage: "land", landed: true }) }));
    expect(at("stopped")).toEqual(["deploy", "stopped", "red", "attempt"]);
    expect(at("cancelled")).toEqual(["deploy", "not live yet", "muted", null]);
  });

  test("a revert before it was live reads at Land, and settles", () => {
    const l = read({ land: landed, reach: null, reach_read: "read", reverted: { at: 1, sha: "9f8e7d6c5b" } });
    expect([track(l), l.now.word, l.stages[2].line, lifecycleSettled(l)]).toEqual(["done done back skipped skipped", "reverted", "Reverted by 9f8e7d6", true]);
  });

  test("a wait in line says its place and how long", () => {
    const l = read({ run: run("in_line", { place: 3, since: 0 }) });
    expect([l.now.detail, nowElapsed(l.now, 6 * 60_000)]).toEqual(["3rd", "6m"]);
  });
});
