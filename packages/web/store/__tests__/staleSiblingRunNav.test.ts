import { afterEach, describe, expect, it } from "bun:test";
import { useInboxStore, type InboxSession } from "../inboxStore";
import { staleRunKey, staleRunsOf } from "../staleRuns";

// ct-105492: a long run of stale sibling sessions from one project sits in the
// queue, and Ctrl+J/K (session.next / navigateDown) crosses it one row per
// press. A person stepped through ~55 three-day-old outreach sessions with
// near-duplicate titles to reach the recent ones they wanted. A run of old,
// same-project rows must be passable in one press (folded into one row, or
// stepped past as a group), while recent rows stay on their own rows.

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
const STALE = 55;

const session = (id: string, extra: Partial<InboxSession> = {}): InboxSession => ({
  _id: id,
  session_id: `session-${id}`,
  updated_at: NOW,
  started_at: NOW,
  agent_type: "claude_code",
  message_count: 12,
  is_idle: true,
  has_pending: false,
  last_user_message: "go",
  title: `Session ${id}`,
  ...extra,
});

function seed() {
  const rows: InboxSession[] = [];
  // Recent sessions from other projects, the ones the person came for.
  for (let i = 0; i < 3; i++) {
    rows.push(session(`recent${i}`, {
      title: `Recent work ${i}`,
      project_path: `/repo/other${i}`,
      git_root: `/repo/other${i}`,
      updated_at: NOW - (i + 1) * 60_000,
      started_at: NOW - (i + 1) * 60_000 - 1000,
    }));
  }
  // The stale run: one project, three days old, near-duplicate titles.
  for (let i = 0; i < STALE; i++) {
    const t = NOW - 3 * DAY - i * 60_000;
    rows.push(session(`stale${i}`, {
      title: `Outreach project review ${i}`,
      project_path: "/repo/outreach",
      git_root: "/repo/outreach",
      updated_at: t,
      started_at: t - 1000,
    }));
  }
  // A row from another project below the run: what the person is trying to reach.
  rows.push(session("beyond", {
    title: "Pricing page copy",
    project_path: "/repo/site",
    git_root: "/repo/site",
    updated_at: NOW - 4 * DAY,
    started_at: NOW - 4 * DAY - 1000,
  }));
  useInboxStore.setState({
    sessions: Object.fromEntries(rows.map((r) => [r._id, r])),
    clientState: {},
    recentFreezeOrder: null,
  });
}

describe("a run of stale same-project siblings (ct-105492)", () => {
  afterEach(() => {
    useInboxStore.getState().thawRecentOrder();
    useInboxStore.setState({ sessions: {}, clientState: {}, recentFreezeOrder: null });
  });

  it("next crosses the whole run in one or two presses", () => {
    seed();
    const store = () => useInboxStore.getState();
    const order = store().visualOrder().map((s) => s._id);
    // Recent rows stay on their own rows, and the row beyond the run is reachable.
    for (const id of ["recent0", "recent1", "recent2", "beyond"]) expect(order).toContain(id);
    // Stand on the last recent row, just above the run, and press next until
    // the cursor reaches the row beyond it (or stops moving).
    store().navigateToSession("recent2");
    expect(store().currentSessionId).toBe("recent2");
    let presses = 0;
    let prev = store().currentSessionId;
    while (presses < STALE + 5 && store().currentSessionId !== "beyond") {
      store().navigateDown();
      presses++;
      if (store().currentSessionId === prev) break;
      prev = store().currentSessionId;
    }
    expect(store().currentSessionId).toBe("beyond");
    // At most one stop on the run itself (its folded row), then past it.
    expect(presses).toBeLessThanOrEqual(2);
  });
});

describe("the stale-run fold (ct-105492)", () => {
  afterEach(() => {
    useInboxStore.getState().thawRecentOrder();
    useInboxStore.setState({ sessions: {}, clientState: {}, recentFreezeOrder: null, pendingPermissions: {} } as any);
  });
  const store = () => useInboxStore.getState();
  const order = () => store().visualOrder().map((s) => s._id);

  it("prev from below crosses the run in one press", () => {
    seed();
    store().navigateToSession("beyond");
    store().navigateUp();
    expect(store().currentSessionId).toBe("recent2");
  });

  it("an opened run walks its members again, and folding restores the skip", () => {
    seed();
    const key = staleRunKey("working", "/repo/outreach");
    const sorted = Object.values(store().sessions).sort((a, b) => b.updated_at - a.updated_at);
    const [run] = staleRunsOf(sorted, { sectionKey: "working", now: Date.now(), folds: {}, holds: () => false });
    expect(run).toMatchObject({ key, name: "outreach", open: false });
    expect(run.ids.length).toBe(STALE);
    expect(order()).not.toContain("stale0");
    store().toggleCollapsedSection(key);
    expect(order()).toContain("stale0");
    store().navigateToSession("recent2");
    store().navigateDown();
    expect(store().currentSessionId).toBe("stale0");
    store().toggleCollapsedSection(key);
    expect(order()).not.toContain("stale1");
  });

  it("a pinned row and a row with an open permission ask keep their own rows", () => {
    seed();
    useInboxStore.setState({
      sessions: { ...store().sessions, stale10: { ...store().sessions.stale10, is_pinned: true, inbox_pinned_at: NOW } },
      pendingPermissions: { p1: { _id: "p1", conversation_id: "stale30", status: "pending" } },
    } as any);
    const ids = order();
    expect(ids).toContain("stale10");
    expect(ids).toContain("stale30");
    // Runs on either side of them still fold.
    expect(ids).not.toContain("stale5");
    expect(ids).not.toContain("stale40");
  });

  it("a run shorter than four, or broken by a recent row, stays unfolded", () => {
    const rows = ["a", "b", "c"].map((id, i) => ({ _id: id, updated_at: NOW - 3 * DAY - i, git_root: "/repo/x" }));
    expect(staleRunsOf(rows, { sectionKey: "done", now: NOW, folds: {}, holds: () => false })).toEqual([]);
    const mixed = [...rows, { _id: "fresh", updated_at: NOW, git_root: "/repo/x" }, { _id: "d", updated_at: NOW - 3 * DAY, git_root: "/repo/x" }];
    expect(staleRunsOf(mixed, { sectionKey: "done", now: NOW, folds: {}, holds: () => false })).toEqual([]);
    const four = [...rows, { _id: "d", updated_at: NOW - 3 * DAY, git_root: "/repo/x" }];
    expect(staleRunsOf(four, { sectionKey: "done", now: NOW, folds: {}, holds: () => false })[0].ids).toEqual(["a", "b", "c", "d"]);
  });
});
