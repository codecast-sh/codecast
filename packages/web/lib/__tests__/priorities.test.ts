// /priorities as pure functions: each owner's order, the person's pending
// writes painted over the server's rows, and a refused write taking itself back.
// Run: bun test lib/__tests__/priorities.test.ts
import { describe, expect, test } from "bun:test";
import type { PriorityStep } from "@codecast/shared/contracts/priorities";
import {
  behindLabel, listMeta, listRows, passDue, milestoneStartHref, nextPassLabel, ownerGroups, paintArchive, paintDrop, paintMerge, paintPriorityDone, paintSnooze, snoozePresets, wakesLabel, paintMove, paintSessionMove, paintSessionNotThis, paintStatus, paintStepDone, paintTier, paintUndoStepDone, pastBadge, prioritySig,
  withLiveRanks, writeOrRestore,
  type PriorityRow,
} from "../priorities";
import { parseComposeLink } from "../composeLink";
import { buildModels, lastDays } from "../priorityList";
import { priorityPlaceReader } from "../../store/priorityOrder";

describe("buildModels: each milestone's state", () => {
  const NOW = new Date(2026, 10, 26, 9).getTime();
  const sess = (state: string, mine = true) => ({ short_id: `jx7${state}`, conversation_id: `c-${state}`, title: state, state, mine, workflow: false, why: ["mapped"], last_active_at: NOW } as any);
  const model = (over: Partial<PriorityRow>, sessions: any[] = [], live: (id: string) => any = () => undefined) => buildModels([row("pri-1", {
    steps: [step("s1", "critical")],
    links: [{ key: "s1", sessions, sessions_more: 0, plan: null, part_of: [], looks_done: false, correction_pending: false }],
    ...over,
  } as any)], undefined, live, lastDays(10, NOW))[0].milestones[0].state;
  test("the inbox's live verdict sets the state; with nobody on it, the owner's active priority offers New session", () => {
    expect(model({}, [sess("dormant")]).kind).toBe("dormant");
    // Where the inbox counts it as needing you, whatever its glyph: an error in Needs You asks too.
    expect(model({}, [sess("dormant")], () => ({ mark: "needs_you", asks: true, target: "c-dormant" })).kind).toBe("needs_you");
    expect(model({}, [sess("dormant")], () => ({ mark: "error", asks: true, target: "c-dormant" })).kind).toBe("needs_you");
    // Not counted there, the inbox's own mark stands: a hosted stop's error, a done check, a change on its way out.
    expect(model({}, [sess("dormant")], () => ({ mark: "error", asks: false, target: "c-dormant" })).kind).toBe("error");
    expect(model({}, [sess("dormant")], () => ({ mark: "done", asks: false, target: "c-dormant" })).kind).toBe("finished");
    expect(model({}, [sess("dormant")], () => ({ mark: "shipping", asks: false, target: "c-dormant" })).kind).toBe("shipping");
    // A stashed session is nobody on it: the owner's milestone offers a New session.
    expect(model({}, [sess("dormant")], () => ({ mark: "stashed", asks: false, target: "c-dormant" })).kind).toBe("start");
    expect(model({ mine: false }, [sess("dormant")], () => ({ mark: "stashed", asks: false, target: "c-dormant" })).kind).toBe("start");
    expect(model({}, []).kind).toBe("start");
  });
  test("a teammate's active priority offers Start as the viewer's own does; a past one nothing; a teammate's ask reads needs you", () => {
    expect(model({ mine: false }).kind).toBe("start");
    expect(model({ status: "set_aside" }).kind).toBe("none");
    expect(model({}, [sess("needs_you", false)]).kind).toBe("needs_you");
    // Drawn by the viewer's inbox as asking, though not asking the viewer: a teammate's own ask still reads needs you, never asleep.
    expect(model({}, [sess("needs_you", false)], () => ({ mark: "needs_you", asks: false, target: "c-needs_you" })).kind).toBe("needs_you");
    // The viewer's own drawn the same way is the inbox's verdict: asleep.
    expect(model({}, [sess("needs_you")], () => ({ mark: "needs_you", asks: false, target: "c-needs_you" })).kind).toBe("dormant");
    // Not drawn by the inbox, the viewer's own needs_you reads idle, never asleep.
    expect(model({}, [sess("needs_you")]).kind).toBe("idle");
  });
  test("a milestone takes its sessions' best mark in the rail's order: shipping over a done or idle sibling, under working", () => {
    const marks: Record<string, string> = { "c-idle": "idle", "c-dormant": "done", "c-working": "working", "c-shipping": "shipping" };
    const live = (id: string) => ({ mark: marks[id], asks: false, target: id });
    expect(model({}, [sess("idle"), sess("dormant"), sess("shipping")], live)).toMatchObject({ kind: "shipping", session: { conversation_id: "c-shipping" } });
    expect(model({}, [sess("shipping"), sess("working")], live).kind).toBe("working");
    // Checked off, it reads done whatever its sessions do, as long as none asks.
    expect(model({ steps: [step("s1", "critical", true)] }, [sess("shipping")], live).kind).toBe("done");
  });
});

const step = (key: string, tier: "critical" | "polish", done = false, refs: PriorityStep["refs"] = []): PriorityStep => ({ key, title: `Step ${key}`, tier, tier_set_by: "pass", refs, done });

function row(short_id: string, over: Partial<PriorityRow> = {}): PriorityRow {
  return {
    _id: `id-${short_id}` as any,
    short_id,
    title: `Title ${short_id}`,
    summary: "",
    status: "active",
    rank: null,
    person_pos: null,
    ai_rank: null,
    rank_source: "ai",
    serves: null,
    steps: [],
    counts: { critical_done: 0, critical_total: 0 },
    workspace: "team:t1",
    user_id: "me" as any,
    owner: "Jason",
    owner_image: null,
    mine: true,
    first_seen_at: 0,
    last_active_at: 0,
    done_at: null,
    session_count: 0,
    sessions: [],
    ...over,
  } as PriorityRow;
}

const ids = (rows: PriorityRow[]) => rows.map((r) => r.short_id);

describe("ownerGroups", () => {
  test("the viewer's group first, active in rank order, then done, quiet and set aside", () => {
    const rows = [
      row("pri-3", { ai_rank: 2 }),
      row("pri-1", { ai_rank: 1 }),
      row("pri-9", { status: "set_aside" }),
      row("pri-7", { status: "quiet", last_active_at: 5 }),
      row("pri-8", { status: "done", done_at: 10 }),
      row("pri-4", { status: "merged" }),
      row("pri-5", { ai_rank: 1, user_id: "ash" as any, owner: "Ashot", mine: false }),
    ];
    const groups = ownerGroups(rows);
    expect(groups.map((g) => g.owner)).toEqual(["Jason", "Ashot"]);
    expect(ids(groups[0].active)).toEqual(["pri-1", "pri-3"]);
    expect(ids(groups[0].past)).toEqual(["pri-8", "pri-7", "pri-9"]);
    expect(ids(groups[1].active)).toEqual(["pri-5"]);
  });
});

describe("a session's move, \"not this\" and a merge relink its inbox row at once", () => {
  // The links name each session's conversation; the inbox reads the conversation's own priority_id and step.
  const linked = (key: string, conv: string) => ({ key, sessions: [{ short_id: `jx7${conv}`, conversation_id: conv, title: conv, state: "dormant", mine: true, workflow: false, why: ["mapped"], last_active_at: 0 }], sessions_more: 0, plan: null, part_of: [], looks_done: false, correction_pending: false });
  const world = () => {
    const one = row("pri-1", { ai_rank: 1, steps: [step("s1", "critical"), step("s2", "critical")], links: [linked("s1", "c-one") as any, { ...linked("s2", "x"), sessions: [] } as any] });
    const two = row("pri-2", { ai_rank: 2, steps: [step("s1", "critical")], links: [linked("s1", "c-two") as any], sessions: [{ short_id: "jx7c-two", title: "c-two", step_key: "s1" }], session_count: 1 });
    const sessions: Record<string, any> = { "c-one": { _id: "c-one", priority_id: one._id, priority_step_key: "s1" }, "c-two": { _id: "c-two", priority_id: two._id, priority_step_key: "s1" } };
    return { one, two, s: { priorities: { [one._id]: one, [two._id]: two }, sessions } };
  };
  const rankOf = (w: ReturnType<typeof world>, conv: string) =>
    priorityPlaceReader({ priorities: w.s.priorities as any, sessions: w.s.sessions, currentUser: { _id: "me" }, clientState: { ui: { active_team_id: "t1" } } })(w.s.sessions[conv]);

  test("a move puts the conversation on its new priority and milestone: its inbox rank follows before the server echoes", () => {
    const w = world();
    expect(rankOf(w, "c-two")?.rank).toBe(2);
    paintSessionMove(w.s as any, "jx7c-two", w.two, w.one, "s2");
    expect(w.s.sessions["c-two"]).toMatchObject({ priority_id: w.one._id, priority_step_key: "s2" });
    expect(rankOf(w, "c-two")).toMatchObject({ rank: 1, step: 1 });
  });

  test("\"not this priority\" leaves the conversation on none", () => {
    const w = world();
    paintSessionNotThis(w.s as any, "jx7c-two", w.two);
    expect(w.s.sessions["c-two"]).toMatchObject({ priority_id: null, priority_step_key: null });
    expect(rankOf(w, "c-two")).toBeNull();
  });

  test("\"not this priority\" on a teammate's mapped-only row takes the session off its milestone at once", () => {
    const theirs = row("pri-5", { mine: false, user_id: "ash" as any, steps: [step("s1", "critical")], mapped_links: [linked("s1", "c-five") as any], sessions: [{ short_id: "jx7c-five", title: "c-five", step_key: "s1" }], session_count: 1 });
    const s = { priorities: { [theirs._id]: theirs }, sessions: { "c-five": { _id: "c-five", priority_id: theirs._id, priority_step_key: "s1" } } };
    paintSessionNotThis(s as any, "jx7c-five", theirs);
    expect(theirs.mapped_links![0].sessions).toEqual([]);
    expect(s.sessions["c-five"]).toMatchObject({ priority_id: null, priority_step_key: null });
  });

  test("dropping a milestone takes its mapped links with it", () => {
    const theirs = row("pri-6", { steps: [step("s1", "critical"), step("s2", "critical")], mapped_links: [linked("s1", "c-six") as any, linked("s2", "c-seven") as any] });
    paintDrop({ priorities: { [theirs._id]: theirs } } as any, theirs, "s1");
    expect(theirs.mapped_links!.map((l) => l.key)).toEqual(["s2"]);
  });

  test("a merge carries every conversation on the merged priority to its new milestone keys", () => {
    const w = world();
    paintMerge(w.s as any, w.two, w.one);
    expect(w.s.sessions["c-two"]).toMatchObject({ priority_id: w.one._id, priority_step_key: "s3" });
    expect(w.s.sessions["c-one"]).toMatchObject({ priority_id: w.one._id, priority_step_key: "s1" });
    expect(rankOf(w, "c-two")?.rank).toBe(1);
  });

  test("a merge into one of the viewer's own rows past the list's link budget (mapped links only) carries the merged milestones' links too", () => {
    const w = world();
    w.one.mapped_links = w.one.links;
    delete w.one.links;
    paintMerge(w.s as any, w.two, w.one);
    expect(w.one.links).toBeUndefined();
    expect(w.one.mapped_links!.map((l) => l.key)).toEqual(["s1", "s2", "s3"]);
  });
});

describe("the store actions' paints", () => {
  const fresh = () => [row("pri-1", { ai_rank: 1 }), row("pri-2", { ai_rank: 2 }), row("pri-3", { ai_rank: 3 }), row("pri-4", { ai_rank: 1, user_id: "ash" as any, mine: false })];

  test("a drag places the row between its new neighbours, as the server's move does, among its owner's active ones only", () => {
    const rows = fresh();
    paintMove(rows, "pri-3", 1);
    expect(ids(ownerGroups(rows)[0].active)).toEqual(["pri-3", "pri-1", "pri-2"]);
    expect(withLiveRanks(rows).map((r) => [r.short_id, r.rank, r.person_pos, r.rank_source])).toEqual([
      ["pri-1", 2, null, "ai"], ["pri-2", 3, null, "ai"], ["pri-3", 1, 0, "person"], ["pri-4", null, null, "ai"],
    ]);
  });

  test("a teammate's priorities keep the server's rank (1..n over what the viewer reads), and are ordered by it", () => {
    const rows = [row("pri-1", { ai_rank: 1 }), row("pri-6", { rank: 2, user_id: "ash" as any, mine: false }), row("pri-5", { rank: 1, user_id: "ash" as any, mine: false })];
    const live = withLiveRanks(rows);
    expect(live.map((r) => [r.short_id, r.rank])).toEqual([["pri-1", 1], ["pri-6", 2], ["pri-5", 1]]);
    expect(ids(ownerGroups(live)[1].active)).toEqual(["pri-5", "pri-6"]);
  });

  test("past the end lands last; up and down step one place", () => {
    const rows = fresh();
    paintMove(rows, "pri-1", 99);
    expect(ids(ownerGroups(rows)[0].active)).toEqual(["pri-2", "pri-3", "pri-1"]);
    paintMove(rows, "pri-1", "up");
    expect(ids(ownerGroups(rows)[0].active)).toEqual(["pri-2", "pri-1", "pri-3"]);
    paintMove(rows, "pri-2", "down");
    expect(ids(ownerGroups(rows)[0].active)).toEqual(["pri-1", "pri-2", "pri-3"]);
    expect(withLiveRanks(rows).find((r) => r.short_id === "pri-2")!.rank).toBe(2);
  });

  test("a step dragged across the line changes tier and the critical count follows", () => {
    const r = row("pri-1", { ai_rank: 1, steps: [step("s1", "critical", true), step("s2", "critical"), step("s3", "polish")] });
    paintTier(r, "s2", "polish");
    expect(r.steps.map((s) => s.tier)).toEqual(["critical", "polish", "polish"]);
    expect(r.steps[1].tier_set_by).toBe("person");
    expect(r.counts).toEqual({ critical_done: 1, critical_total: 1 });
  });

  test("checking off the last critical milestone paints the priority done at once, in its place; unchecking reopens it", () => {
    const rows = [row("pri-1", { ai_rank: 1, steps: [step("s1", "critical", true), step("s2", "critical"), step("s3", "polish")] }), row("pri-2", { ai_rank: 2 })];
    const [r] = rows;
    paintStepDone(r, "s2", true, 5_000);
    expect(r).toMatchObject({ status: "done", done_at: 5_000, ai_rank: 1 });
    expect(ids(ownerGroups(rows)[0].active)).toEqual(["pri-2"]);
    paintUndoStepDone(r, "s2", null);
    expect(r).toMatchObject({ status: "active", done_at: null, ai_rank: 1 });
    expect(ids(ownerGroups(rows)[0].active)).toEqual(["pri-1", "pri-2"]);
    // Re-tiering or dropping the last open critical milestone finishes it too.
    paintTier(r, "s2", "polish");
    expect(r.status).toBe("done");
    const d = row("pri-3", { steps: [step("s1", "critical", true), step("s2", "critical")] });
    paintDrop({ priorities: {}, priorityDetails: {} } as any, d, "s2");
    expect(d.status).toBe("done");
    // A status the person holds, or a set-aside, is never painted over.
    const held = row("pri-4", { status_set_by: "person", steps: [step("s1", "critical")] });
    paintStepDone(held, "s1", true, 5_000);
    expect(held.status).toBe("active");
  });

  test("stash leaves the ranking; restore comes back last", () => {
    const rows = fresh();
    paintStatus(rows, "pri-1", "set_aside");
    expect(ids(ownerGroups(rows)[0].active)).toEqual(["pri-2", "pri-3"]);
    expect(ids(ownerGroups(rows)[0].past)).toEqual(["pri-1"]);
    const back = [...fresh(), row("pri-6", { status: "set_aside" })];
    paintStatus(back, "pri-6", "active");
    expect(ids(ownerGroups(back)[0].active)).toEqual(["pri-1", "pri-2", "pri-3", "pri-6"]);
    // Restored with the place after every ranked one, as the server writes it: no active priority is left without a place.
    expect(back.find((r) => r.short_id === "pri-6")!.ai_rank).toBe(4);
  });

  test("restore keeps the place of a quiet or sleeping one, and clears a close and a hide", () => {
    const quiet = [...fresh().map((r) => (r.short_id === "pri-2" ? { ...r, status: "quiet" as const } : r))];
    paintStatus(quiet, "pri-2", "active");
    expect(ids(ownerGroups(quiet)[0].active)).toEqual(["pri-1", "pri-2", "pri-3"]);
    expect(quiet.find((r) => r.short_id === "pri-2")!.status_set_by).toBe("person");
    const asleep = fresh().map((r) => (r.short_id === "pri-1" ? { ...r, snoozed_until: Date.now() + 3_600_000 } : r));
    expect(ids(ownerGroups(asleep)[0].sleeping)).toEqual(["pri-1"]);
    expect(ids(ownerGroups(asleep)[0].active)).toEqual(["pri-2", "pri-3"]);
    paintStatus(asleep, "pri-1", "active");
    expect(asleep.find((r) => r.short_id === "pri-1")!.snoozed_until).toBeUndefined();
    expect(ids(ownerGroups(asleep)[0].active)).toEqual(["pri-1", "pri-2", "pri-3"]);
    const closed = fresh();
    paintPriorityDone(closed.find((r) => r.short_id === "pri-2")!, 1000, true);
    paintArchive(closed.find((r) => r.short_id === "pri-2")!, true);
    expect(closed.find((r) => r.short_id === "pri-2")).toMatchObject({ status: "done", abandoned: true, archived: true });
    paintStatus(closed, "pri-2", "active");
    expect(closed.find((r) => r.short_id === "pri-2")).toMatchObject({ status: "active", abandoned: undefined, archived: undefined, done_at: null });
  });

  test("a sleeping priority holds no rank and leaves no gap; it wakes into its place when the time passes", () => {
    const at = Date.now() + 3_600_000;
    const rows = fresh().map((r) => (r.short_id === "pri-2" ? { ...r, snoozed_until: at } : r));
    const ranks = (list: PriorityRow[]) => Object.fromEntries(withLiveRanks(list).map((r) => [r.short_id, r.rank]));
    expect(ranks(rows)).toMatchObject({ "pri-1": 1, "pri-2": null, "pri-3": 2 });
    const realNow = Date.now;
    Date.now = () => at + 1;
    try {
      expect(ranks(rows)).toMatchObject({ "pri-1": 1, "pri-2": 2, "pri-3": 3 });
    } finally {
      Date.now = realNow;
    }
  });

  test("snooze sets the wake on an active row only; null wakes it", () => {
    const [a] = fresh();
    paintSnooze(a, 5_000);
    expect(a.snoozed_until).toBe(5_000);
    paintSnooze(a, null);
    expect(a.snoozed_until).toBeUndefined();
    const stashed = row("pri-9", { status: "set_aside" });
    paintSnooze(stashed, 5_000);
    expect(stashed.snoozed_until).toBeUndefined();
  });
});

describe("writeOrRestore", () => {
  const refused = (e: unknown) => String((e as Error)?.message).includes("Uncaught");
  async function run(error?: Error) {
    const restored: PriorityRow[][] = [];
    const errors: string[] = [];
    const before = [row("pri-3", { rank: 3 })];
    await writeOrRestore(async () => { if (error) throw error; }, before, (rows) => restored.push(rows), (m) => errors.push(m), refused);
    return { restored, errors, before };
  }

  test("a write that lands leaves its paint", async () => {
    expect(await run()).toMatchObject({ restored: [], errors: [] });
  });

  test("a refused write puts the rows back and reports the server's reason", async () => {
    const r = await run(new Error("[CONVEX M(dispatch:dispatch)] [Request ID: x] Server Error\nUncaught Error: pri-3 is Ashot's priority; only they can change it"));
    expect(r.restored).toEqual([r.before]);
    expect(r.errors).toEqual(["pri-3 is Ashot's priority; only they can change it"]);
  });

  test("a write still on its way keeps its paint", async () => {
    expect(await run(new Error("network down"))).toMatchObject({ restored: [], errors: [] });
  });
});

describe("steps", () => {
  const s = step("s1", "critical", false, [{ kind: "task", id: "ct-12" }, { kind: "session", id: "jx2" }, { kind: "pr", id: "acme/web#4" }]);
  const r = row("pri-1", { title: "Trusted evals", steps: [s] });

  test("Start opens the composer on a brief of live references, linked to the milestone and its plan", () => {
    const link = (href: string) => parseComposeLink(new URLSearchParams(href.split("?")[1]));
    const tasks: Record<string, { title: string; status: string }> = { "ct-12": { title: "Grader faults", status: "done" }, "ct-13": { title: "Seed the goals", status: "in_progress" } };
    const m = { step: step("s1", "critical", false, [{ kind: "task", id: "ct-12" }, { kind: "task", id: "ct-13" }, { kind: "task", id: "ct-14" }, { kind: "pr", id: "acme/web#4" }]), plan: { short_id: "pl-7" } };
    // A finished task is left out; one the store does not know goes by its id.
    expect(link(milestoneStartHref(r, m, (id) => tasks[id]))).toEqual({
      draft: "pri-1, milestone: Step s1\nOpen tasks:\n- ct-13 Seed the goals\n- ct-14\nPlan: pl-7\nRun `cast priorities show pri-1` for current detail.",
      task: "ct-13", priority: "pri-1", step: "s1", plan: "pl-7",
    });
    // No milestone plan: the priority's own. No task, no plan: the reference lines alone.
    expect(link(milestoneStartHref({ ...r, plan: { short_id: "pl-2" } }, { step: step("s9", "polish"), plan: null }, () => undefined))).toEqual({
      draft: "pri-1, milestone: Step s9\nPlan: pl-2\nRun `cast priorities show pri-1` for current detail.",
      priority: "pri-1", step: "s9", plan: "pl-2",
    });
    expect(link(milestoneStartHref(r, { step: step("s9", "polish") }, () => undefined))).toEqual({
      draft: "pri-1, milestone: Step s9\nRun `cast priorities show pri-1` for current detail.",
      priority: "pri-1", step: "s9",
    });
  });
});

test("finished reads won (or closed), idle and stashed say so", () => {
  const day = new Date(2026, 10, 19, 12).getTime();
  expect(pastBadge({ status: "done", done_at: day, last_active_at: 0 })).toBe("✓ Done Nov 19");
  expect(pastBadge({ status: "done", done_at: day, last_active_at: 0, abandoned: true })).toBe("✕ Closed Nov 19");
  expect(pastBadge({ status: "quiet", done_at: null, last_active_at: day })).toBe("Idle since Nov 19");
  expect(pastBadge({ status: "set_aside", done_at: null, last_active_at: day })).toBe("Stashed");
});

test("a sleeping row says when it wakes", () => {
  const now = new Date(2026, 11, 12, 14).getTime();
  expect(wakesLabel(new Date(2026, 11, 12, 17).getTime(), now)).toBe("Wakes today 5 PM");
  expect(wakesLabel(new Date(2026, 11, 13, 9).getTime(), now)).toBe("Wakes tomorrow 9 AM");
  expect(wakesLabel(new Date(2026, 11, 14, 9).getTime(), now)).toBe("Wakes Mon Dec 14");
  expect(wakesLabel(new Date(2027, 0, 12, 9).getTime(), now)).toBe("Wakes Tue Jan 12 2027");
});

test("snooze presets: tomorrow and next Monday at 9am, two weeks and a month on", () => {
  const now = new Date(2026, 11, 12, 14).getTime(); // a Saturday
  const p = Object.fromEntries(snoozePresets(now).map((x) => [x.key, new Date(x.until)]));
  expect([p.tomorrow.getDate(), p.tomorrow.getHours()]).toEqual([13, 9]);
  expect([p.monday.getDay(), p.monday.getDate(), p.monday.getHours()]).toEqual([1, 14, 9]);
  expect(p["2w"].getTime() - now).toBe(14 * 86_400_000);
  expect([p.month.getMonth(), p.month.getDate()]).toEqual([0, 12]);
  // From a Monday, next Monday is a week on.
  const monday = new Date(2026, 11, 14, 8).getTime();
  expect(new Date(snoozePresets(monday)[1].until).getDate()).toBe(21);
});

describe("the pass's timing", () => {
  test("a list answer's rows feed the store; its timing reads beside them", () => {
    const rows = [row("pri-1")];
    const answer = { priorities: rows, own_truncated: false, teammates_truncated: false, next_pass_at: 5, behind_by_ms: 7 };
    expect(listRows(answer)).toBe(rows);
    expect(listRows(null)).toBeUndefined();
    expect(listMeta(answer)).toEqual({ next_pass_at: 5, behind_by_ms: 7 });
    expect(listMeta(undefined)).toEqual({ next_pass_at: null, behind_by_ms: null });
    // A next pass that is due is a pass running now.
    expect(passDue({ next_pass_at: 5, behind_by_ms: null }, 5)).toBe(true);
    expect(passDue({ next_pass_at: 6, behind_by_ms: null }, 5)).toBe(false);
    expect(passDue({ next_pass_at: null, behind_by_ms: null }, 5)).toBe(false);
  });

  test("the header says behind only past a day and two hours (the pass runs once a day)", () => {
    expect(behindLabel(undefined)).toBeNull();
    expect(behindLabel(23 * 3_600_000)).toBeNull();
    expect(behindLabel(26 * 3_600_000)).toBeNull();
    expect(behindLabel(30.5 * 3_600_000)).toBe("Behind by 30h");
  });

  test("the next pass reads as a time today, with its weekday on another day, and not once it has passed", () => {
    const now = new Date(2026, 10, 25, 10, 0).getTime();
    expect(nextPassLabel(new Date(2026, 10, 25, 15, 0).getTime(), now)).toBe("Next pass 3:00 PM");
    expect(nextPassLabel(new Date(2026, 10, 26, 1, 5).getTime(), now)).toBe("Next pass Thu 1:05 AM");
    expect(nextPassLabel(now - 1, now)).toBeNull();
    expect(nextPassLabel(null, now)).toBeNull();
  });
});

describe("prioritySig", () => {
  const plan = (short_id: string, title: string, done = 1) => ({ short_id, title, done, total: 4, size: 4 });
  const sess = (over: Record<string, unknown> = {}) => ({ short_id: "jx7a", conversation_id: "conv-a", title: "A session", state: "dormant", mine: true, workflow: false, why: ["mapped"], last_active_at: 1, ...over });
  const link = (over: Record<string, unknown> = {}) => ({ key: "s1", sessions: [sess()], sessions_more: 0, plan: plan("pl-1", "The plan"), part_of: [plan("pl-2", "The program")], looks_done: false, correction_pending: false, ...over });
  const base = row("pri-1", { steps: [step("s1", "critical")], links: [link()] as any, plan: plan("pl-3", "Priority plan") as any });
  const changed = (links: unknown, over: Partial<PriorityRow> = {}) => prioritySig({ ...base, links: links as any, ...over }) !== prioritySig(base);

  test("wakes on every field a row draws from its links: looks done, a session's identity and kind, plan titles, what a milestone is part of", () => {
    expect(changed([link({ looks_done: true })])).toBe(true);
    expect(changed([link({ sessions: [sess({ conversation_id: "conv-b" })] })])).toBe(true);
    expect(changed([link({ sessions: [sess({ mine: false })] })])).toBe(true);
    expect(changed([link({ sessions: [sess({ workflow: true })] })])).toBe(true);
    expect(changed([link({ sessions: [sess({ started_by_viewer: true })] })])).toBe(true);
    expect(changed([link({ plan: plan("pl-1", "The plan, renamed") })])).toBe(true);
    expect(changed([link({ part_of: [plan("pl-2", "Another program")] })])).toBe(true);
    expect(changed([link()], { plan: plan("pl-3", "Priority plan, renamed") as any })).toBe(true);
    expect(changed([link()])).toBe(false);
  });

  test("wakes when a milestone's ref swaps kind or id at the same count", () => {
    const withRefs = (refs: PriorityStep["refs"]) => prioritySig({ ...base, steps: [step("s1", "critical", false, refs)] });
    const one = withRefs([{ kind: "task", id: "ct-1" }]);
    expect(withRefs([{ kind: "pr", id: "ct-1" }])).not.toBe(one);
    expect(withRefs([{ kind: "task", id: "ct-2" }])).not.toBe(one);
    expect(withRefs([{ kind: "task", id: "ct-1" }])).toBe(one);
  });
});
