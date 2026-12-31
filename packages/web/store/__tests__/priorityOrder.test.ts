import { describe, expect, it } from "bun:test";
import { computeVisualOrder, placeInboxRows, resolveInboxViewMode, type InboxSession } from "../inboxStore";
import { inboxViewModes } from "../inboxViewModes";
import { priorityOrderSig, priorityPlaceReader, priorityRanks, rankLabelOf, sortByPriority, sortQueueByPriority, walkPick } from "../priorityOrder";
import { withLiveRanks } from "../../lib/priorities";

// The inbox's Priorities view: the status sections stay, each sorted by the
// viewer's priority a session serves: by rank in any workspace (other
// workspaces' from priorityRanks), the active workspace's first on a tie,
// sessions of one priority in their existing order, every other session last in its existing order: unlinked, a teammate's priority, one with
// no rank, or one in another workspace whose rank has not loaded.
// computeVisualOrder is what Ctrl+J/K walks and walkOrder (Ctrl+I) reads.

const cid = (t: string) => `${t}z${t.length}`.padEnd(32, "0");
const tag = (s: InboxSession) => (s.session_id ?? "").slice("session-".length);
const ME = "user_me";
const PRIORITIES_TEAM = { _id: "team_p", name: "Team", features: { priorities: true } };

// One clock read for every row: a tick between two rows would put the older one first.
const NOW = Date.now();

const session = (id: string, extra: Partial<InboxSession> = {}): InboxSession => ({
  _id: cid(id),
  session_id: `session-${id}`,
  updated_at: NOW - 60_000,
  agent_status_updated_at: NOW - 60_000,
  last_role_is_user: false,
  agent_type: "claude_code",
  message_count: 3,
  is_idle: true,
  has_pending: false,
  last_user_message: "hi",
  title: `Session ${id}`,
  user_id: ME,
  ...(extra.is_idle === false
    ? { agent_status: "working" as const, last_heartbeat: NOW - 5_000, daemon_alive_until: NOW + 85_000 }
    : {}),
  ...extra,
});

// A rank here is the pass's slot (ai_rank); null is a priority set aside, which has none.
const priority = (id: string, rank: number | null, user_id = ME) => ({
  _id: id, short_id: `pri-${id}`, title: `${id} title`, status: rank == null ? "set_aside" : "active", ai_rank: rank, person_pos: null, workspace: "team:team_p", last_active_at: 0, user_id,
  mine: user_id === ME, counts: { critical_done: 0, critical_total: 0 },
});
const priorities = {
  pA: priority("pA", 1),
  pB: priority("pB", 2),
  pAside: priority("pAside", null),
  pTheirs: priority("pTheirs", 1, "user_teammate"),
} as any;

const link = (priority_id: string) => ({ priority_id });

// Listed so the unranked rows come first in the input: the sort must move them.
const rows = [
  // Waiting longest, so the Status view files it first in Needs You.
  session("none1", { updated_at: NOW - 3 * 3_600_000, agent_status_updated_at: NOW - 3 * 3_600_000 }),
  session("b"),
  session("theirs", link("pTheirs")),
  session("a2", link("pA")),
  session("aside", link("pAside")),
  session("bs1", link("pB")),
  session("none2"),
  session("a1", link("pA")),
  session("a3", link("pA")),
  // Its priority is in another workspace, so this window never loaded it.
  session("other", link("pOtherWorkspace")),
  session("wknone", { is_idle: false }),
  session("wkb", { is_idle: false, ...link("pB") }),
  session("wka", { is_idle: false, ...link("pA") }),
];

const state = (mode: "priorities" | "grouped") => ({
  sessions: Object.fromEntries(rows.map((s) => [s._id, s])),
  sessionsWithQueuedMessages: new Set<string>(),
  activeProjectFilter: null,
  pendingMessages: {},
  currentSessionId: null,
  pendingSessionCreates: {},
  activeBucketFilter: null,
  bucketAssignments: {},
  buckets: {},
  showFavorites: false,
  collapsedSections: {},
  recentFreezeOrder: null,
  currentUser: { _id: ME },
  priorities,
  teams: [PRIORITIES_TEAM],
  clientState: { ui: { inbox_view_mode: mode, active_team_id: PRIORITIES_TEAM._id } },
});

describe("the inbox view with none chosen", () => {
  it("is Priorities in a workspace with the feature on, and grouped elsewhere", () => {
    const on = { teams: [PRIORITIES_TEAM], clientState: { ui: { active_team_id: PRIORITIES_TEAM._id } } };
    expect(resolveInboxViewMode(on)).toBe("priorities");
    expect(resolveInboxViewMode({ ...on, teams: [{ ...PRIORITIES_TEAM, features: { priorities: false } }] })).toBe("grouped");
    // A chosen view, and the legacy flat flag, still win.
    expect(resolveInboxViewMode({ ...on, clientState: { ui: { ...on.clientState.ui, inbox_view_mode: "grouped" } } })).toBe("grouped");
    expect(resolveInboxViewMode({ ...on, clientState: { ui: { ...on.clientState.ui, inbox_flat_view: true } } })).toBe("time");
  });

  it("lists Priorities first in the picker while the feature is on", () => {
    const base = { hasLabels: false, hasPlans: false, orgLenses: [], hasTriggers: false, hasMachines: false };
    expect(inboxViewModes({ ...base, hasPriorities: true }).slice(0, 2)).toEqual(["priorities", "grouped"]);
    expect(inboxViewModes({ ...base, hasPriorities: false })[0]).toBe("grouped");
  });
});

describe("a stored Priorities view in a workspace with the feature off", () => {
  it("reads as the grouped view: no rank order and no rank walk from the cached priorities", () => {
    const on = state("priorities");
    const off = { ...on, teams: [{ ...PRIORITIES_TEAM, features: { priorities: false } }] };
    expect(resolveInboxViewMode(on)).toBe("priorities");
    expect(resolveInboxViewMode(off)).toBe("grouped");
    // The personal workspace borrows the flag from the viewer's teams: on while one has it on.
    expect(resolveInboxViewMode({ ...on, clientState: { ui: { inbox_view_mode: "priorities" } } })).toBe("priorities");
    expect(resolveInboxViewMode({ ...off, clientState: { ui: { inbox_view_mode: "priorities" } } })).toBe("grouped");
    expect(computeVisualOrder(off).map(tag)).toEqual(computeVisualOrder(state("grouped")).map(tag));
    expect(computeVisualOrder(off).map(tag)).not.toEqual(computeVisualOrder(on).map(tag));
  });
});

describe("sortQueueByPriority", () => {
  it("keeps each session's asks together and in order, the sessions by rank, the unranked after in queue order", () => {
    const place: Record<string, { rank: number } | null> = { a: null, b: { rank: 2 }, c: { rank: 1 }, d: null };
    const queue = [{ conversationId: "a", k: 1 }, { conversationId: "b", k: 2 }, { conversationId: "c", k: 3 }, { conversationId: "b", k: 4 }, { conversationId: "d", k: 5 }];
    expect(sortQueueByPriority(queue, (id) => place[id]).map((i) => i.k)).toEqual([3, 2, 4, 1, 5]);
  });
});

/** The reader over these priorities, other workspaces' ranks and a viewer, in team_p. */
const readerOf = (p: any = priorities, ranks: Record<string, { _id: string; workspace: string; rank: number; short_id: string; title: string }> = {}, viewer: string | null = ME) =>
  priorityPlaceReader({ priorities: p, priorityRanks: ranks, currentUser: viewer ? { _id: viewer } : null, clientState: { ui: { active_team_id: PRIORITIES_TEAM._id } } });
const PERSONAL = `user:${ME}`;
const elsewhere = { pOtherWorkspace: { _id: "pOtherWorkspace", workspace: PERSONAL, rank: 1, short_id: "pri-9", title: "Personal goal" } };

describe("sortByPriority", () => {
  it("orders by rank, sessions of one priority in their given order, then unranked in their given order", () => {
    const placeOf = readerOf();
    expect(sortByPriority(rows.filter((s) => s.is_idle), placeOf).map(tag)).toEqual([
      "a2", "a1", "a3", "bs1", "none1", "b", "theirs", "aside", "none2", "other",
    ]);
  });

  it("sorts by rank across workspaces, the active workspace's first on a tie, before the unranked", () => {
    const ranks = { ...elsewhere, pFar: { _id: "pFar", workspace: "team:other", rank: 2, short_id: "pri-10", title: "Far" }, pNear: { _id: "pNear", workspace: PERSONAL, rank: 3, short_id: "pri-11", title: "Near" } };
    const extra = [session("far", link("pFar")), session("near", link("pNear"))];
    // Another workspace's #1 (other) sits above this workspace's #2 (bs1); each tie at #1 and #2 puts this workspace's first.
    expect(sortByPriority([...extra, ...rows.filter((s) => s.is_idle)], readerOf(priorities, ranks)).map(tag)).toEqual([
      "a2", "a1", "a3", "other", "bs1", "far", "near", "none1", "b", "theirs", "aside", "none2",
    ]);
  });

  it("reads no rank for no link, a teammate's priority, a priority without a rank, or no viewer", () => {
    const placeOf = readerOf();
    expect(placeOf(session("x"))).toBeNull();
    expect(placeOf(session("x", link("pTheirs")))).toBeNull();
    expect(placeOf(session("x", link("pAside")))).toBeNull();
    expect(readerOf(priorities, elsewhere, null)(session("x", link("pA")))).toBeNull();
    expect(placeOf(session("x", link("pB")))).toEqual({ rank: 2, workspace: null, shortId: "pri-pB", title: "pB title", own: false });
    // A priority whose rank is not loaded anywhere has no chip, not a placeholder.
    expect(rankLabelOf(placeOf(session("x", link("pOtherWorkspace"))))).toBeNull();
  });

  it("reads another workspace's rank and title off priorityRanks, labelled with that workspace", () => {
    const placeOf = readerOf(priorities, elsewhere);
    expect(placeOf(session("x", link("pOtherWorkspace")))).toEqual({ rank: 1, workspace: PERSONAL, shortId: "pri-9", title: "Personal goal", own: false });
    expect(rankLabelOf(placeOf(session("x", link("pOtherWorkspace"))))).toEqual({ rank: 1, workspace: PERSONAL, shortId: "pri-9", title: "Personal goal", own: false });
    expect(rankLabelOf(placeOf(session("x", link("pB"))))).toEqual({ rank: 2, workspace: null, shortId: "pri-pB", title: "pB title", own: false });
    // One label object per rank, workspace and priority, so a card's prop keeps its identity.
    expect(rankLabelOf(placeOf(session("y", link("pB"))))).toBe(rankLabelOf(placeOf(session("x", link("pB")))));
    // A renamed priority is a new label, so its chips redraw.
    const renamed = readerOf({ ...priorities, pB: { ...priorities.pB, title: "Renamed" } }, elsewhere);
    expect(rankLabelOf(renamed(session("x", link("pB"))))?.title).toBe("Renamed");
  });

  it("reads the active workspace's rank off its loaded rows, and marks a loaded row of another workspace with that workspace", () => {
    // priorities.list's push has not come yet: the active workspace's rank is in priorityRanks and draws with no mark.
    const cold = readerOf({}, { pB: { _id: "pB", workspace: `team:${PRIORITIES_TEAM._id}`, rank: 2, short_id: "pri-pB", title: "pB title" } });
    expect(cold(session("x", link("pB")))).toEqual({ rank: 2, workspace: null, shortId: "pri-pB", title: "pB title", own: false });
    // A row loaded from the personal workspace is not this workspace's rank: it is numbered among its own workspace's rows.
    const lingering = { ...priorities, pOtherWorkspace: { ...priority("pOtherWorkspace", 5), workspace: PERSONAL } };
    expect(readerOf(lingering, elsewhere)(session("x", link("pOtherWorkspace")))).toEqual({ rank: 1, workspace: PERSONAL, shortId: "pri-9", title: "Personal goal", own: false });
  });

  it("marks the session that runs the priority as its own, from a loaded row or from priorityRanks", () => {
    const runs = session("runs", link("pB"));
    const loaded = readerOf({ ...priorities, pB: { ...priorities.pB, session_id: runs._id } }, elsewhere);
    expect(loaded(runs)?.own).toBe(true);
    expect(loaded(session("worker", link("pB")))?.own).toBe(false);
    const cold = readerOf({}, { pB: { _id: "pB", workspace: `team:${PRIORITIES_TEAM._id}`, rank: 2, short_id: "pri-pB", title: "pB title", session_id: runs._id } });
    expect(cold(runs)?.own).toBe(true);
    // Its own session is a different label from a worker's, so the chip redraws.
    expect(rankLabelOf(loaded(runs))).not.toBe(rankLabelOf(loaded(session("worker", link("pB")))));
  });
});

describe("ranks count open priorities only, as /priorities numbers them (withLiveRanks)", () => {
  // The viewer's o1, c2 (done), o3 on the scale.
  const mine = (id: string, person_pos: number, done: boolean, workspace = `team:${PRIORITIES_TEAM._id}`) => ({
    ...priority(id, null), status: done ? "done" : "active", person_pos, workspace, rank: null, rank_source: "person",
    counts: { critical_done: done ? 1 : 0, critical_total: 1 },
  });
  const world = (workspace?: string) => ({ o1: mine("o1", 1, false, workspace), c2: mine("c2", 2, true, workspace), o3: mine("o3", 3, false, workspace) });
  const pageRanks = (w: object) => Object.fromEntries(withLiveRanks(Object.values(w) as any).map((r) => [r._id, r.rank]));

  it("a completed priority has no chip, and the open ones after it renumber as on the page", () => {
    const w = world();
    expect(pageRanks(w)).toEqual({ o1: 1, c2: null, o3: 2 });
    const placeOf = readerOf(w);
    expect(placeOf(session("x", link("o3")))?.rank).toBe(2);
    expect(placeOf(session("x", link("c2")))).toBeNull();
    expect(Object.fromEntries(priorityRanks(w as any))).toEqual({ o1: 1, o3: 2 });
  });

  it("another workspace's chip reads its loaded row over the server's rank, which still counts the completed one; an unloaded row keeps the server's", () => {
    const w = world(PERSONAL);
    const server = {
      c2: { _id: "c2", workspace: PERSONAL, rank: 2, short_id: "pri-c2", title: "c2 title" },
      o3: { _id: "o3", workspace: PERSONAL, rank: 3, short_id: "pri-o3", title: "o3 title" },
    };
    const placeOf = readerOf(w, server);
    expect(placeOf(session("x", link("o3")))).toMatchObject({ rank: pageRanks(w).o3, workspace: PERSONAL });
    expect(placeOf(session("x", link("c2")))).toBeNull();
    expect(readerOf({}, server)(session("x", link("o3")))?.rank).toBe(3);
    // The phone outside its Priorities view does not trust cached rows: the server's number.
    const cold = priorityPlaceReader({ priorities: w as any, priorityRanks: server, currentUser: { _id: ME }, clientState: { ui: { active_team_id: PRIORITIES_TEAM._id } } }, { activeRowsLive: false });
    expect(cold(session("x", link("o3")))?.rank).toBe(3);
  });

  it("an evaluating priority has no chip and holds no rank: the open ones after it renumber", () => {
    const w = { ...world(), c2: { ...world().c2, status: "evaluating" } };
    expect(pageRanks(w)).toEqual({ o1: 1, c2: null, o3: 2 });
    expect(readerOf(w)(session("x", link("c2")))).toBeNull();
    expect(readerOf(w)(session("x", link("o3")))?.rank).toBe(2);
  });

  it("a priority completing wakes the order", () => {
    const w = world();
    const checked = { ...w, o3: { ...w.o3, status: "done" } };
    expect(priorityOrderSig({ priorities: checked as any })).not.toBe(priorityOrderSig({ priorities: w as any }));
  });
});

describe("priorityRanks", () => {
  it("reads the effective order: a priority the person placed above the pass's ranks first", () => {
    const placed = { ...priorities, pB: { ...priorities.pB, person_pos: 0.5 } };
    expect([...priorityRanks(placed)]).toEqual([["pB", 1], ["pA", 2], ["pTheirs", 1]]);
    const placeOf = readerOf(placed);
    expect(sortByPriority([session("a1", link("pA")), session("bs1", link("pB"))], placeOf).map(tag)).toEqual(["bs1", "a1"]);
  });
});

describe("computeVisualOrder in the Priorities view", () => {
  it("keeps the status sections and sorts each by rank, then unlinked in the Status view's order", () => {
    const grouped = computeVisualOrder(state("grouped")).map(tag);
    const unranked = new Set(["none1", "b", "theirs", "aside", "none2", "other", "wknone"]);
    const statusOrderOf = (section: string[]) => grouped.filter((t) => section.includes(t) && unranked.has(t));
    const needsYou = ["none1", "b", "theirs", "a2", "aside", "bs1", "none2", "a1", "a3", "other"];
    expect(computeVisualOrder(state("priorities")).map(tag)).toEqual([
      "a1", "a2", "a3", "bs1", ...statusOrderOf(needsYou),
      "wka", "wkb", "wknone",
    ]);
    // Same sections as the Status view: Needs You above Working there too.
    expect(grouped.slice(0, needsYou.length).sort()).toEqual([...needsYou].sort());
  });

  it("Ctrl+I (walkOrder needsYou) lands on the highest-ranked Needs You session", () => {
    expect(computeVisualOrder(state("grouped"), { walk: "needsYou" }).map(tag)[0]).not.toBe("a1");
    const walked = computeVisualOrder(state("priorities"), { walk: "needsYou" }).map(tag);
    expect(walked[0]).toBe("a1");
    expect(walked).not.toContain("wka");
  });

  it("Ctrl+I walks on from the open session during a streak of presses, and starts at the top otherwise", () => {
    const walked = computeVisualOrder(state("priorities"), { walk: "needsYou" });
    const id = (t: string) => walked.find((s) => tag(s) === t)!._id;
    const pick = (current: string | null, walking: boolean) => {
      const s = walkPick(walked, current, walking);
      return s ? tag(s) : null;
    };
    // A streak: each press goes on from the session the last one opened, wrapping.
    expect(pick(id("a1"), true)).toBe("a2");
    expect(pick(id("a2"), true)).toBe("a3");
    expect(pick(walked.at(-1)!._id, true)).toBe("a1");
    // The open session left the walk (it was answered): the top.
    expect(pick(cid("wka"), true)).toBe("a1");
    // A fresh press (after a click, or nothing open): the top, wherever you are.
    expect(pick(null, false)).toBe("a1");
    expect(pick(id("a2"), false)).toBe("a1");
    // ...but never the open session itself: from the top row, the one after it.
    expect(pick(id("a1"), false)).toBe("a2");
    // A walk holding only the open session gives nothing, so Ctrl+I falls through to Done.
    expect(walkPick([walked[0]], walked[0]._id, true)).toBeUndefined();
    expect(walkPick([walked[0]], walked[0]._id, false)).toBeUndefined();
  });

  it("Ctrl+I never lands on a Couldn't finish row first, however it ranks", () => {
    // A hosted conversation that ended on a stop sits in Needs You's placement
    // but the panel draws it under "Couldn't finish", below Needs You.
    // Its priority outranks every other: the plain rank sort would put it first.
    const stopped = session("stopped", { agent_type: "codecast", hosted_stop: "error", ...link("pTop") } as Partial<InboxSession>);
    const s = state("priorities");
    s.sessions = { ...s.sessions, [stopped._id]: stopped };
    s.priorities = { ...priorities, pTop: priority("pTop", 0) };
    const walked = computeVisualOrder(s, { walk: "needsYou" }).map(tag);
    expect(walked[0]).toBe("a1");
    expect(walked.at(-1)).toBe("stopped");
    // And the full order draws it after every Needs You row, before Working.
    const order = computeVisualOrder(s).map(tag);
    expect(order.indexOf("stopped")).toBe(order.indexOf("wka") - 1);
  });

  it("Decisions sorts by rank as every other section does; Pinned keeps the person's order", () => {
    const asking = (id: string, extra: Partial<InboxSession> = {}) => session(id, { awaiting_input: true, ...extra } as Partial<InboxSession>);
    const s = state("priorities");
    const at = (minutes: number) => ({ updated_at: Date.now() - minutes * 60_000, agent_status_updated_at: Date.now() - minutes * 60_000 });
    const qs = [asking("qnone", at(3)), asking("qb", { ...link("pB"), ...at(2) }), asking("qa", { ...link("pA"), ...at(1) })];
    s.sessions = { ...s.sessions, ...Object.fromEntries(qs.map((q) => [q._id, q])) };
    // The Status view files them by its own order, not by rank.
    const status = computeVisualOrder({ ...s, clientState: { ui: { inbox_view_mode: "grouped" } } }).map(tag);
    expect(status.slice(0, 3)).not.toEqual(["qa", "qb", "qnone"]);
    expect(computeVisualOrder(s).map(tag).slice(0, 3)).toEqual(["qa", "qb", "qnone"]);
  });

  it("a collapsed section is skipped, as in the Status view", () => {
    const s = { ...state("priorities"), collapsedSections: { needs_input: true } };
    expect(computeVisualOrder(s).map(tag)).toEqual(["wka", "wkb", "wknone"]);
  });

  it("the placed sections are the ones the Status view places", () => {
    const placed = placeInboxRows(state("priorities") as any, { focusedId: null });
    expect(placed.needsInput.length).toBe(10);
    expect(placed.working.length).toBe(3);
  });
});
