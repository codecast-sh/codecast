import { describe, expect, it } from "bun:test";
import type { InboxSession } from "../inboxStore";
import { placeSections } from "./placeTestHarness";

// ct-102780 (replay rp-28378): the person started a session, and in their
// open window it filed in no section under Group by Status. They switched the
// sidebar's Group by to Created to find the "Untitled · Starting ·
// Connecting" row. The row this window received is a real conversation the
// viewer owns, started seconds ago, with no messages yet, and this window
// never focused it or had its create in flight: placeInboxRows reads that as
// a never-engaged pre-warm blank and renders it nowhere.
describe("a session the viewer just started elsewhere", () => {
  it("shows in New under the status grouping", () => {
    const now = Date.now();
    const me = "user-ashot";
    const started: InboxSession = {
      _id: "conv-started-elsewhere",
      session_id: "session-started-elsewhere",
      agent_type: "claude_code",
      user_id: me,
      project_path: "/Users/ashot/src/codecast",
      git_root: "/Users/ashot/src/codecast",
      title: undefined,
      message_count: 0,
      agent_status: "starting",
      is_idle: false,
      has_pending: false,
      last_role_is_user: false,
      started_at: now - 20_000,
      updated_at: now - 20_000,
      agent_status_updated_at: now - 20_000,
    } as InboxSession;

    const placed = placeSections({ [started._id]: started }, new Set(), new Set(), {
      now,
      currentUser: { _id: me },
      currentSessionId: "conv-something-else",
    });
    const rendered = [
      ...placed.questions, ...placed.pinned, ...placed.newSessions, ...placed.needsInput,
      ...placed.working, ...placed.dormant, ...placed.done,
    ].map((s) => s._id);
    expect(rendered).toContain("conv-started-elsewhere");
    expect(placed.newSessions.map((s) => s._id)).toContain("conv-started-elsewhere");
  });

  const me = "user-ashot";
  const blank = (over: Partial<InboxSession>, now: number): InboxSession => ({
    _id: "conv-started-elsewhere",
    session_id: "session-started-elsewhere",
    agent_type: "claude_code",
    user_id: me,
    project_path: "/Users/ashot/src/codecast",
    message_count: 0,
    agent_status: "starting",
    is_idle: false,
    has_pending: false,
    last_role_is_user: false,
    started_at: now - 20_000,
    updated_at: now - 20_000,
    ...over,
  } as InboxSession);
  const renderedIds = (row: InboxSession, now: number, currentSessionId = "conv-something-else") => {
    const placed = placeSections({ [row._id]: row }, new Set(), new Set(), { now, currentUser: { _id: me }, currentSessionId });
    return [
      ...placed.questions, ...placed.pinned, ...placed.newSessions, ...placed.needsInput,
      ...placed.working, ...placed.dormant, ...placed.done,
    ].map((s) => s._id);
  };

  it("does not lift a teammate's new session", () => {
    const now = Date.now();
    expect(renderedIds(blank({ user_id: "user-other" }, now), now)).not.toContain("conv-started-elsewhere");
  });

  it("does not lift a worker an agent spawned under the viewer", () => {
    const now = Date.now();
    expect(renderedIds(blank({ spawned_by_conversation_id: "conv-lead" }, now), now)).not.toContain("conv-started-elsewhere");
    expect(renderedIds(blank({ agent_task_id: "task-schedule" }, now), now)).not.toContain("conv-started-elsewhere");
  });

  it("keeps a pre-warm hidden once its agent is up", () => {
    const now = Date.now();
    expect(renderedIds(blank({ agent_status: "idle" }, now), now)).not.toContain("conv-started-elsewhere");
  });

  it("keeps a blank hidden once its start window has passed", () => {
    const now = Date.now();
    expect(renderedIds(blank({ started_at: now - 10 * 60_000, updated_at: now - 10 * 60_000 }, now), now)).not.toContain("conv-started-elsewhere");
  });

  it("leaves New when the start window ends, on the same rows", () => {
    const now = Date.now();
    const row = blank({}, now);
    expect(renderedIds(row, now)).toContain("conv-started-elsewhere");
    expect(renderedIds(row, now + 3 * 60_000)).not.toContain("conv-started-elsewhere");
  });
});
