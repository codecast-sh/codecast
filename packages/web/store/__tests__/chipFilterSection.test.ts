import { describe, expect, test } from "bun:test";
import { chipFilterSection, type InboxSession } from "../inboxStore";
import { placeSections } from "./placeTestHarness";

const row = (id: string, extra: Partial<InboxSession> = {}) => ({ _id: id, ...extra }) as InboxSession;

describe("chipFilterSection", () => {
  // A project's main session rides its role's standing session, which works in
  // another project; its workers nest under it. The project chip used to drop
  // the standing card and everything under it, leaving the inbox empty.
  const lead = row("lead");
  const main = row("main", { org_role_id: "role" } as Partial<InboxSession>);
  const worker = row("worker");
  const other = row("other");
  const subs = new Map<string, InboxSession[]>([["lead", [main, row("elsewhere", { org_role_id: "role" } as Partial<InboxSession>)]], ["main", [worker]]]);
  const inProject = new Set(["main", "worker"]);
  const matches = (s: InboxSession) => inProject.has(s._id);

  test("a matching role session under a dropped role card stands in its place", () => {
    expect(chipFilterSection([lead, other], subs, matches).map((s) => s._id)).toEqual(["main"]);
  });

  test("a matching card keeps its nested rows under it, not beside it", () => {
    expect(chipFilterSection([main], subs, matches).map((s) => s._id)).toEqual(["main"]);
  });

  // A plan lead in one repo spawned its workers in another. Under the workers'
  // project chip every worker used to become its own loose card, the lead
  // vanished, and the Sub-agents option stopped hiding them.
  test("a card whose subagents match stays, and they stay nested under it", () => {
    const planLead = row("planLead");
    const kids = [row("w1"), row("w2"), row("w3")];
    const nest = new Map<string, InboxSession[]>([["planLead", kids], ["w2", [row("deep")]]]);
    const inRepo = (s: InboxSession) => s._id.startsWith("w");
    expect(chipFilterSection([planLead, other], nest, inRepo).map((s) => s._id)).toEqual(["planLead"]);
    expect(chipFilterSection([planLead], new Map([["planLead", [row("x", {})]], ["x", [row("w9")]]]), inRepo).map((s) => s._id)).toEqual(["planLead"]);
  });

  // A closed role session still rides its role's asking card. Under a chip
  // that dropped the card, it stood in its place in Decisions: a closed
  // session with nothing to decide, under a count of 0.
  test("a set-aside role session never stands in for a dropped card", () => {
    const now = Date.now();
    for (const stamp of [{ inbox_dismissed_at: now }, { inbox_killed_at: now }, { inbox_stashed_at: now }, { inbox_snoozed_until: now + 60_000 }]) {
      const set = row("main", { org_role_id: "role", ...stamp } as Partial<InboxSession>);
      expect(chipFilterSection([lead, other], new Map([["lead", [set]]]), matches)).toEqual([]);
    }
  });

  test("a closed role session under an asking card stays out of Decisions under a chip", () => {
    const ME = "users_me";
    const T0 = Date.now();
    const LEAD = "l1234567890123456789012345678901";
    const CHILD = "c1234567890123456789012345678901";
    const base = { user_id: ME, agent_type: "claude_code", agent_status: "idle", is_idle: true, message_count: 3, updated_at: T0 - 60_000 };
    const asking = row(LEAD, { ...base, session_id: "s-l", team_id: "team_union" } as Partial<InboxSession>);
    const closed = row(CHILD, { ...base, session_id: "s-c", parent_conversation_id: LEAD, org_role_id: "role", inbox_dismissed_at: T0 - 5000 } as Partial<InboxSession>);
    const decision = { d1: { _id: "d1", conversation_id: LEAD, status: "pending", blocking: true, question: "Which?", options: [], created_at: T0 - 1000, asked_user_ids: [ME] } };
    const p = placeSections({ [LEAD]: asking, [CHILD]: closed }, new Set(), undefined, { currentUser: { _id: ME }, sessionDecisions: decision });
    expect(p.questions.map((s) => s._id)).toEqual([LEAD]);
    const personalChip = (s: InboxSession) => !(s as { team_id?: string }).team_id;
    expect(chipFilterSection(p.questions, p.subsByParent, personalChip)).toEqual([]);
  });

  test("a cycle in the nesting ends the walk", () => {
    const loop = new Map<string, InboxSession[]>([["a", [row("b")]], ["b", [row("a")]]]);
    expect(chipFilterSection([row("a")], loop, () => false)).toEqual([]);
  });
});
