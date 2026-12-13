import { describe, expect, test } from "bun:test";
import type { InboxSession } from "../../store/inboxStore";
import { placeSections } from "../../store/__tests__/placeTestHarness";
import { chipMatchOf, filterRail, type ChipMatch } from "../railCards";

// Decisions lists only what asks the person something. A role session under
// an asking card stood in for that card when a chip dropped it, so it showed
// in Decisions with nothing to decide while the header counted 0.

const ME = "users_me";
const T0 = Date.now();
const LEAD = "l1234567890123456789012345678901";
const CHILD = "c1234567890123456789012345678901";
const base = { user_id: ME, agent_type: "claude_code", agent_status: "idle", is_idle: true, has_pending: false, message_count: 3, updated_at: T0 - 60_000, agent_status_updated_at: T0 - 60_000 };
const decision = { d1: { _id: "d1", conversation_id: LEAD, status: "pending", blocking: true, question: "Which?", options: [], created_at: T0 - 1000, asked_user_ids: [ME] } };
const personalChip: ChipMatch = { match: (s) => !(s as { team_id?: string }).team_id, projectFilters: [] };

const railOf = (child: Partial<InboxSession>, chip: ChipMatch) => {
  const lead = { ...base, _id: LEAD, session_id: "s-l", title: "lead", team_id: "team_union" } as unknown as InboxSession;
  const kid = { ...base, _id: CHILD, session_id: "s-c", title: "child", parent_conversation_id: LEAD, org_role_id: "role", ...child } as unknown as InboxSession;
  const p = placeSections({ [LEAD]: lead, [CHILD]: kid }, new Set(), undefined, { currentUser: { _id: ME }, sessionDecisions: decision });
  const rows = { questions: p.questions, pinned: p.pinned, newSessions: p.newSessions, needsInput: p.needsInput, done: p.done, dormant: p.dormant, working: p.working, snoozed: p.snoozed, stashed: p.stashed, dismissed: p.dismissed, subsByParent: p.subsByParent };
  return filterRail(rows, chip, () => undefined, T0);
};
const ids = (rows: InboxSession[]) => rows.map((s) => s._id);
const active = (f: ReturnType<typeof filterRail>) => ids([...f.pinned, ...f.newSessions, ...f.needsInput, ...f.done, ...f.dormant, ...f.working]);

describe("a role session standing in for an asking card under a chip", () => {
  test("a working one files under its own placement, not in Decisions", () => {
    const working = { agent_status: "working", is_idle: false, updated_at: T0 - 2_000, agent_status_updated_at: T0 - 2_000, last_heartbeat: T0 - 2_000, daemon_alive_until: T0 + 85_000 } as Partial<InboxSession>;
    const f = railOf(working, personalChip);
    expect(f.questions).toEqual([]);
    expect(ids(f.working)).toEqual([CHILD]);
  });

  test("a closed one shows nowhere", () => {
    const f = railOf({ inbox_dismissed_at: T0 - 5_000 } as Partial<InboxSession>, personalChip);
    expect(f.questions).toEqual([]);
    expect(active(f)).toEqual([]);
  });

  test("with no chip the asking card is the one row in Decisions", () => {
    const f = railOf({}, chipMatchOf({}));
    expect(ids(f.questions)).toEqual([LEAD]);
  });
});
