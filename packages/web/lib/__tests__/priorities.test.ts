// /priorities as pure functions: each owner's order, the person's pending
// writes painted over the server's rows, and a refused write taking itself back.
// Run: bun test lib/__tests__/priorities.test.ts
import { describe, expect, test } from "bun:test";
import type { PriorityItem, PrioritySessionState } from "@codecast/shared/contracts/priorities";
import { itemStateOfSession } from "@codecast/shared/contracts/priorityDerive";
import {
  behindLabel, listMeta, listRows, passDue, nextPassLabel, ownerGroups, paintArchive, paintMerge, paintPriorityDone, paintSnooze, priorDoneOf, wakesLabel, paintMove, paintSessionMove, paintSessionNotThis, paintStatus, paintTaskMove, pastBadge, prioritySig,
  withLiveRanks, writeOrRestore,
  type PriorityRow,
} from "../priorities";
import { buildModels, closedFinished, lastDays, sessionRowStatus } from "../priorityList";
import { priorityPlaceReader } from "../../store/priorityOrder";

describe("buildModels: each item's state", () => {
  const NOW = new Date(2026, 10, 26, 9).getTime();
  const sess = (state: PrioritySessionState, mine = true, at = NOW) => ({
    kind: "session", id: `c-${state}`, short_id: `jx7${state}`, title: state, state: itemStateOfSession(state), session_state: state,
    mine, started_by_viewer: mine, last_active_at: at,
  } as PriorityItem);
  const models = (items: PriorityItem[], live: (id: string) => any = () => undefined) => buildModels([row("pri-1", { items })], undefined, live, lastDays(10, NOW))[0];
  const stateOf = (item: PriorityItem, live?: (id: string) => any) => {
    const m = models([item], live);
    return [...m.open, ...m.done][0].state;
  };

  test("the inbox's live verdict sets a session's state", () => {
    expect(stateOf(sess("dormant"))).toBe("idle");
    // Where the inbox counts it as needing you, whatever its glyph: an error in Needs You asks too.
    expect(stateOf(sess("dormant"), () => ({ mark: "needs_you", asks: true, target: "c-dormant" }))).toBe("needs_you");
    expect(stateOf(sess("dormant"), () => ({ mark: "error", asks: true, target: "c-dormant" }))).toBe("needs_you");
    // Not counted there, the inbox's own mark stands: an error still sorts with Needs you, a Done check (finished, not yet read) is delivered and open, a change on its way out works.
    expect(stateOf(sess("dormant"), () => ({ mark: "error", asks: false, target: "c-dormant" }))).toBe("needs_you");
    expect(stateOf(sess("dormant"), () => ({ mark: "done", asks: false, target: "c-dormant" }))).toBe("delivered");
    // Only one that left the inbox (dismissed or closed: the Closed mark) is done.
    expect(stateOf(sess("dormant"), () => ({ mark: "killed", asks: false, target: "c-dormant" }))).toBe("done");
    expect(stateOf(sess("dormant"), () => ({ mark: "shipping", asks: false, target: "c-dormant" }))).toBe("working");
    expect(stateOf(sess("dormant"), () => ({ mark: "stashed", asks: false, target: "c-dormant" }))).toBe("idle");
  });

  test("a teammate's ask reads needs you; the viewer's own reads needs you only when it asks them", () => {
    expect(stateOf(sess("needs_you", false))).toBe("needs_you");
    // Drawn by the viewer's inbox as asking, though not asking the viewer: a teammate's own ask still reads needs you.
    expect(stateOf(sess("needs_you", false), () => ({ mark: "needs_you", asks: false, target: "c-needs_you" }))).toBe("needs_you");
    // The viewer's own drawn the same way is the inbox's verdict: idle.
    expect(stateOf(sess("needs_you"), () => ({ mark: "needs_you", asks: false, target: "c-needs_you" }))).toBe("idle");
    // Not drawn by the inbox, the viewer's own needs_you reads idle.
    expect(stateOf(sess("needs_you"))).toBe("idle");
  });

  test("open items sort needs you, working, idle, delivered, unstarted, the done ones apart; a press opens what the inbox draws", () => {
    const task = (short_id: string, status: string) => ({ kind: "task", id: `t-${short_id}`, short_id, title: short_id, status, priority: "high", critical: true, state: status === "done" ? "done" : "unstarted", last_active_at: NOW, by: "pass" } as PriorityItem);
    // The finished session the inbox still files under Done (newer than the idle one) sorts after idle; the one that left the inbox is done.
    const live = (id: string) => (id === "c-working" ? { mark: "working", asks: false, target: "lead-conv" } : id === "c-done" ? { mark: "done", asks: false, target: "c-done" } : undefined);
    const m = models([task("ct-1", "open"), task("ct-2", "done"), sess("done"), sess("killed"), sess("dormant", true, NOW - 3_600_000), sess("working"), sess("needs_you", false)], live);
    expect(m.open.map((l) => [l.short_id, l.state])).toEqual([["jx7needs_you", "needs_you"], ["jx7working", "working"], ["jx7dormant", "idle"], ["jx7done", "delivered"], ["ct-1", "unstarted"]]);
    expect(m.done.map((l) => l.short_id).sort()).toEqual(["ct-2", "jx7killed"]);
    expect(m.open.find((l) => l.short_id === "jx7working")!.href).toBe("/conversation/lead-conv");
    expect(m.open.find((l) => l.short_id === "ct-1")!.href).toBe("/tasks/ct-1");
  });

  test("a closed session that was done when it closed draws the finished check; one closed unfinished draws Closed's cross", () => {
    const finished = { ...sess("killed"), id: "c-fin", short_id: "jx7fin", finished: true } as PriorityItem;
    // Done and still in the inbox (its result not yet read) keeps the inbox's own Done mark.
    const m = models([finished, sess("killed"), sess("done")], (id) => (id === "c-done" ? { mark: "done", asks: false, target: "c-done" } : undefined));
    const line = (id: string) => [...m.open, ...m.done].find((l) => l.short_id === id)!;
    expect([line("jx7fin").state, sessionRowStatus(line("jx7fin")).mark, closedFinished(line("jx7fin"))]).toEqual(["done", "done", true]);
    expect([line("jx7killed").state, sessionRowStatus(line("jx7killed")).mark, closedFinished(line("jx7killed"))]).toEqual(["done", "killed", false]);
    expect([line("jx7done").state, closedFinished(line("jx7done"))]).toEqual(["delivered", false]);
    // The inbox drawing it closed changes nothing: finished is the session's own word.
    const drawn = models([finished], () => ({ mark: "killed", asks: false, target: "c-fin" }));
    expect(closedFinished(drawn.done[0])).toBe(true);
  });
});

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
    items: [],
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
    correction_pending: false,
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

describe("a session's move, \"not this\" and a merge", () => {
  const sessItem = (conv: string, extra: Record<string, unknown> = {}) => ({
    kind: "session", id: conv, short_id: `jx7${conv}`, title: conv, state: "idle", session_state: "dormant", mine: true, started_by_viewer: true, last_active_at: 7, ...extra,
  } as PriorityItem);
  const taskItem = (short_id: string, priority = "high", status = "open") => ({
    kind: "task", id: `t-${short_id}`, short_id, title: short_id, status, priority, critical: priority === "high" || priority === "urgent", state: "unstarted", last_active_at: 1, by: "pass",
  } as PriorityItem);
  // c-two stands for ct-7, one of pri-2's critical tasks.
  const world = () => {
    const one = row("pri-1", { ai_rank: 1, items: [sessItem("c-one"), taskItem("ct-1")], sessions: [{ short_id: "jx7c-one", title: "c-one" }], session_count: 1 });
    const two = row("pri-2", {
      ai_rank: 2,
      items: [sessItem("c-two", { task: "ct-7", task_status: "in_progress", task_priority: "high" }), taskItem("ct-8")],
      sessions: [{ short_id: "jx7c-two", title: "c-two" }], session_count: 1,
    });
    const sessions: Record<string, any> = { "c-one": { _id: "c-one", priority_id: one._id }, "c-two": { _id: "c-two", priority_id: two._id } };
    const tasks: Record<string, any> = { "t-ct-7": { _id: "t-ct-7", short_id: "ct-7", title: "Ship the thing" } };
    return { one, two, s: { priorities: { [one._id]: one, [two._id]: two }, sessions, tasks } };
  };
  const rankOf = (w: ReturnType<typeof world>, conv: string) =>
    priorityPlaceReader({ priorities: w.s.priorities as any, sessions: w.s.sessions, currentUser: { _id: "me" }, clientState: { ui: { active_team_id: "t1" } } })(w.s.sessions[conv]);
  const shorts = (r: PriorityRow) => r.items.map((i) => i.short_id);

  test("a move puts the conversation on its new priority: its inbox rank follows before the server echoes", () => {
    const w = world();
    expect(rankOf(w, "c-two")?.rank).toBe(2);
    paintSessionMove(w.s as any, "jx7c-two", w.two, w.one);
    expect(w.s.sessions["c-two"]).toMatchObject({ priority_id: w.one._id });
    expect(rankOf(w, "c-two")?.rank).toBe(1);
  });

  test("a session that stood for a task leaves that task behind on the old priority; it lands on the new one as itself", () => {
    const w = world();
    paintSessionMove(w.s as any, "jx7c-two", w.two, w.one);
    // The task takes the session's place, titled from the store's task row.
    expect(shorts(w.two)).toEqual(["ct-7", "ct-8"]);
    expect(w.two.items[0]).toMatchObject({ kind: "task", id: "t-ct-7", title: "Ship the thing", status: "in_progress", priority: "high", critical: true, state: "idle" });
    expect(w.two.sessions).toEqual([]);
    expect(w.two.session_count).toBe(0);
    // The moved session leads its new priority, the person's, with no task fields.
    expect(shorts(w.one)).toEqual(["jx7c-two", "jx7c-one", "ct-1"]);
    const moved = w.one.items[0] as any;
    expect(moved.set_by_person).toBe(true);
    expect(moved.task).toBeUndefined();
    expect(moved.task_status).toBeUndefined();
    expect(moved.task_priority).toBeUndefined();
    expect(w.one.sessions[0]).toEqual({ short_id: "jx7c-two", title: "c-two", set_by_person: true });
    expect(w.one.session_count).toBe(2);
  });

  test("a session on no priority moves onto one by its _id (the inbox menu): linked, and listed as the person's", () => {
    const w = world();
    w.s.sessions["jx7thre0000"] = { _id: "jx7thre0000", priority_id: null, title: "third" };
    paintSessionMove(w.s as any, "jx7thre0000", undefined, w.one);
    expect(w.s.sessions["jx7thre0000"]).toMatchObject({ priority_id: w.one._id });
    expect(w.one.sessions[0]).toEqual({ short_id: "jx7thre", title: "third", set_by_person: true });
    expect(w.one.session_count).toBe(2);
  });

  test("a task's move takes it off the priority it shows on and lists it first on the new one as the person's", () => {
    const w = world();
    w.s.tasks["t-ct-8"] = { _id: "t-ct-8", short_id: "ct-8", title: "Eight", status: "open", priority: "high", created_at: 5, updated_at: 6 };
    paintTaskMove(w.s as any, "ct-8", w.two, w.one);
    expect(shorts(w.two)).toEqual(["jx7c-two"]);
    expect(shorts(w.one)).toEqual(["ct-8", "jx7c-one", "ct-1"]);
    expect(w.one.items[0]).toMatchObject({ kind: "task", id: "t-ct-8", title: "Eight", status: "open", priority: "high", critical: true, by: "person" });
    // From no priority, a task the store holds joins too; one it does not hold paints nothing.
    paintTaskMove(w.s as any, "ct-7", undefined, w.one);
    expect(shorts(w.one)[0]).toBe("ct-7");
    paintTaskMove(w.s as any, "ct-404", undefined, w.one);
    expect(shorts(w.one)).not.toContain("ct-404");
  });

  test("a move to the priority it is on changes nothing", () => {
    const w = world();
    const before = JSON.stringify(w.two);
    paintSessionMove(w.s as any, "jx7c-two", w.two, w.two);
    expect(JSON.stringify(w.two)).toBe(before);
  });

  test("\"not this priority\" leaves the conversation on none, and its stand-in task behind", () => {
    const w = world();
    paintSessionNotThis(w.s as any, "jx7c-two", w.two);
    expect(w.s.sessions["c-two"]).toMatchObject({ priority_id: null });
    expect(rankOf(w, "c-two")).toBeNull();
    expect(shorts(w.two)).toEqual(["ct-7", "ct-8"]);
    // A session that stood for nothing just goes.
    paintSessionNotThis(w.s as any, "jx7c-one", w.one);
    expect(shorts(w.one)).toEqual(["ct-1"]);
  });

  test("a priority whose page holds its full items paints there alone: one home, never the list row's partial copy too", () => {
    const w = world();
    w.two.items_partial = true;
    const partial = w.two.items;
    const detail = { _id: w.two._id, short_id: "pri-2", corrections: [], shipped_sessions: [], items: [...w.two.items, taskItem("ct-9")] };
    const s = { ...w.s, priorityDetails: { [w.two._id]: detail } };
    paintSessionNotThis(s as any, "jx7c-two", w.two);
    expect(detail.items.map((i) => i.short_id)).toEqual(["ct-7", "ct-8", "ct-9"]);
    expect(w.two.items).toBe(partial);
    // A move onto it lands there too, and its own sessions still follow on the row.
    paintSessionMove(s as any, "jx7c-one", w.one, w.two);
    expect(detail.items.map((i) => i.short_id)).toEqual(["jx7c-one", "ct-7", "ct-8", "ct-9"]);
    expect(w.two.items).toBe(partial);
    expect(w.two.sessions.map((x) => x.short_id)).toEqual(["jx7c-one"]);
  });

  test("a merge joins the items each once, adds the critical paths and carries every conversation over", () => {
    const w = world();
    const shared = taskItem("ct-1");
    w.two.items = [...w.two.items, shared];
    w.one.counts = { critical_done: 0, critical_total: 1, finished: 1, in_flight: 2 };
    w.two.counts = { critical_done: 1, critical_total: 3, finished: 2, in_flight: 0 };
    paintMerge(w.s as any, w.two, w.one);
    expect(shorts(w.one)).toEqual(["jx7c-one", "ct-1", "jx7c-two", "ct-8"]);
    expect(w.one.counts).toEqual({ critical_done: 1, critical_total: 4, finished: 3, in_flight: 2 });
    expect(w.one.session_count).toBe(2);
    expect(w.two).toMatchObject({ status: "merged", status_set_by: "person", person_pos: null, ai_rank: null });
    expect(w.s.sessions["c-two"]).toMatchObject({ priority_id: w.one._id });
    expect(w.s.sessions["c-one"]).toMatchObject({ priority_id: w.one._id });
    expect(rankOf(w, "c-two")?.rank).toBe(1);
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

  test("Mark done's undo keeps who held the status: the person's or its priority session's, never the pass's", () => {
    for (const by of ["person", "session", "pass"] as const) {
      const r = row("pri-9", { status: "active", status_set_by: by });
      expect(priorDoneOf(r)?.status_set_by).toBe(by === "pass" ? undefined : by);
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

  // The phone's alert asks the error whether the dispatch failure line already said it.
  test("the report carries the error itself", async () => {
    const seen: unknown[] = [];
    const error = new Error("Uncaught Error: refused");
    await writeOrRestore(async () => { throw error; }, [], () => {}, (_m, e) => seen.push(e), refused);
    expect(seen).toEqual([error]);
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
  const sessItem = (over: Record<string, unknown> = {}) => ({ kind: "session", id: "conv-a", short_id: "jx7a", title: "A session", state: "idle", session_state: "dormant", mine: true, started_by_viewer: true, last_active_at: 1, ...over } as PriorityItem);
  const taskItem = (over: Record<string, unknown> = {}) => ({ kind: "task", id: "t1", short_id: "ct-1", title: "A task", status: "open", priority: "high", critical: true, state: "unstarted", last_active_at: 1, by: "pass", ...over } as PriorityItem);
  const planItem = (over: Record<string, unknown> = {}) => ({ kind: "plan", id: "p1", short_id: "pl-1", title: "A plan", status: "active", done: 1, total: 4, state: "idle", last_active_at: 1, by: "pass", ...over } as PriorityItem);
  const base = row("pri-1", { items: [sessItem(), taskItem(), planItem()] });
  const changed = (items: PriorityItem[], over: Partial<PriorityRow> = {}) => prioritySig({ ...base, items, ...over }) !== prioritySig(base);

  test("wakes on every field an item line draws", () => {
    expect(changed([sessItem({ state: "needs_you" }), taskItem(), planItem()])).toBe(true);
    expect(changed([sessItem({ id: "conv-b" }), taskItem(), planItem()])).toBe(true);
    expect(changed([sessItem({ mine: false }), taskItem(), planItem()])).toBe(true);
    expect(changed([sessItem({ started_by_viewer: false }), taskItem(), planItem()])).toBe(true);
    expect(changed([sessItem({ task: "ct-9", task_status: "open", task_priority: "high" }), taskItem(), planItem()])).toBe(true);
    expect(changed([sessItem({ title: "Renamed" }), taskItem(), planItem()])).toBe(true);
    expect(changed([sessItem(), taskItem({ status: "done" }), planItem()])).toBe(true);
    expect(changed([sessItem(), taskItem({ priority: "low", critical: false }), planItem()])).toBe(true);
    expect(changed([sessItem(), taskItem(), planItem({ done: 2 })])).toBe(true);
    expect(changed([sessItem(), taskItem(), planItem({ title: "Renamed plan" })])).toBe(true);
    expect(changed([sessItem(), taskItem(), planItem()])).toBe(false);
  });

  test("wakes when an item is added, dropped or swapped at the same count, and when the list is partial or cut", () => {
    expect(changed([sessItem(), taskItem()])).toBe(true);
    expect(changed([sessItem(), taskItem(), planItem(), taskItem({ id: "t2", short_id: "ct-2" })])).toBe(true);
    expect(changed([sessItem(), taskItem({ id: "t2", short_id: "ct-2" }), planItem()])).toBe(true);
    expect(changed(base.items, { items_partial: true })).toBe(true);
    expect(changed(base.items, { items_cut: true })).toBe(true);
    expect(changed(base.items, { counts: { critical_done: 1, critical_total: 1 } })).toBe(true);
  });

  test("wakes when its session's progress estimate is set, moves, or is reset", () => {
    const progress = { pct: 40, confidence: "medium", basis: "x", at: 1 } as const;
    const set = { ...base, progress };
    expect(changed(base.items, { progress })).toBe(true);
    expect(prioritySig({ ...set, progress: { ...progress, pct: 45 } })).not.toBe(prioritySig(set));
    expect(prioritySig({ ...set, progress: { ...progress, at: 2 } })).not.toBe(prioritySig(set));
    expect(prioritySig({ ...set, progress: undefined })).not.toBe(prioritySig(set));
  });
});
