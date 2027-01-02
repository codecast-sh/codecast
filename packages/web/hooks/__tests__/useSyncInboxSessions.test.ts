import { describe, expect, it } from "bun:test";
import { requestAnsweredSince, shouldPlayWaitingSound, stillWaiting } from "../useSyncInboxSessions";
import { useInboxStore, type InboxSession } from "../../store/inboxStore";

const baseSession: InboxSession = {
  _id: "conv1",
  session_id: "session-1",
  // A live working session: recent activity, its daemon heartbeating.
  updated_at: Date.now(),
  last_heartbeat: Date.now(),
  agent_type: "claude_code",
  message_count: 5,
  is_idle: false,
  has_pending: false,
};

function apply(
  sessions: InboxSession[],
  prev: Map<string, boolean> | null,
  notified: Map<string, string>,
) {
  return shouldPlayWaitingSound(sessions, new Set(), prev, notified);
}

describe("shouldPlayWaitingSound", () => {
  it("does not replay the same waiting episode after status flaps", () => {
    const notified = new Map<string, string>();

    let result = apply([{ ...baseSession, agent_status: "working", awaiting_input: false }], null, notified);
    expect(result.play).toBe(false);

    result = apply([{ ...baseSession, agent_status: "working", awaiting_input: true }], result.nextWaiting, notified);
    expect(result.play).toBe(true);

    result = apply([{ ...baseSession, agent_status: "working", awaiting_input: false }], result.nextWaiting, notified);
    expect(result.play).toBe(false);

    result = apply([{ ...baseSession, agent_status: "working", awaiting_input: true }], result.nextWaiting, notified);
    expect(result.play).toBe(false);
  });

  it("rings once for the same terminal dialog on one machine while a session that rang still shows it", () => {
    const notified = new Map<string, string>();
    const on = (id: string, key: string, over: Partial<InboxSession> = {}) => ({ ...baseSession, _id: id, session_id: id, agent_status: "working" as const, awaiting_input: true, dialog_count: 5, dialog_key: key, ...over });
    const idle = (id: string) => on(id, "", { awaiting_input: false, dialog_count: null, dialog_key: null });
    let result = apply([idle("a"), idle("b"), idle("c"), idle("d")], null, notified);
    result = apply([on("a", "mac:1"), idle("b"), idle("c"), idle("d")], result.nextWaiting, notified);
    expect(result.play).toBe(true);
    result = apply([on("a", "mac:1"), on("b", "mac:1"), idle("c"), idle("d")], result.nextWaiting, notified);
    expect(result.play).toBe(false);
    result = apply([on("a", "mac:1"), on("b", "mac:1"), on("c", "mini:1"), idle("d")], result.nextWaiting, notified);
    expect(result.play).toBe(true);
    result = apply([{ ...idle("a"), message_count: 6 }, { ...idle("b"), message_count: 6 }, on("c", "mini:1"), on("d", "mac:1")], result.nextWaiting, notified);
    expect(result.play).toBe(true);
  });

  it("rings once for a terminal dialog while late messages move its count, and again when it reopens", () => {
    const notified = new Map<string, string>();
    const open = (count: number, at: number) => ({ ...baseSession, agent_status: "working" as const, awaiting_input: true, message_count: count, dialog_count: count, dialog_key: "mac:1", dialog_at: at });
    let result = apply([{ ...baseSession, agent_status: "working", awaiting_input: false }], null, notified);
    const plays = [open(5, 100), open(6, 100), { ...open(7, 100), awaiting_input: false, dialog_count: null, dialog_key: null, dialog_at: null }, open(8, 200)].map((row) => {
      result = apply([row], result.nextWaiting, notified);
      return result.play;
    });
    expect(plays).toEqual([true, false, false, true]);
  });

  it("does not ring again for an open terminal dialog once its quiet session's status is no longer trusted", () => {
    const notified = new Map<string, string>();
    const open = { ...baseSession, agent_status: "working" as const, awaiting_input: true, dialog_count: 5, dialog_key: "mac:1", dialog_at: 100 };
    let result = apply([{ ...baseSession, agent_status: "working", awaiting_input: false }], null, notified);
    result = apply([open], result.nextWaiting, notified);
    expect(result.play).toBe(true);
    result = apply([{ ...open, agent_status: "idle", is_idle: true, awaiting_input: false, updated_at: Date.now() - 2 * 3_600_000, agent_status_updated_at: Date.now() - 2 * 3_600_000 }], result.nextWaiting, notified);
    expect(result.play).toBe(false);
    expect([...result.nextWaiting.values()]).toEqual([true]);
  });

  it("plays again for a new waiting episode on the same session", () => {
    const notified = new Map<string, string>();

    let result = apply([{ ...baseSession, agent_status: "working", awaiting_input: false }], null, notified);
    result = apply([{ ...baseSession, agent_status: "working", awaiting_input: true }], result.nextWaiting, notified);
    expect(result.play).toBe(true);

    result = apply([{ ...baseSession, agent_status: "working", awaiting_input: false }], result.nextWaiting, notified);
    result = apply([{ ...baseSession, message_count: 6, agent_status: "working", awaiting_input: true }], result.nextWaiting, notified);
    expect(result.play).toBe(true);
  });

  it("seeds already-waiting sessions without playing on first sync", () => {
    const notified = new Map<string, string>();

    const result = apply([{ ...baseSession, agent_status: "permission_blocked" }], null, notified);
    expect(result.play).toBe(false);
    expect(notified.get("conv1")).toBe("conv1:5:permission_blocked");
  });

  // This sound and the server's needs-input push (convex/notifications.ts
  // checkNeedsInput) are documented mirrors. The server stands down on a killed
  // row via classifyWorkState's `killed` precedence; so must this. ct-41083.
  it("stays silent for a KILLED session that would otherwise chime", () => {
    const notified = new Map<string, string>();

    let result = apply([{ ...baseSession, agent_status: "working", awaiting_input: false, inbox_killed_at: 900 }], null, notified);
    result = apply([{ ...baseSession, agent_status: "working", awaiting_input: true, inbox_killed_at: 900 }], result.nextWaiting, notified);
    expect(result.play).toBe(false);
    expect(notified.has("conv1")).toBe(false);
  });

  it("still chimes for the equivalent LIVE session (the killed case isn't silencing everything)", () => {
    const notified = new Map<string, string>();

    let result = apply([{ ...baseSession, agent_status: "working", awaiting_input: false }], null, notified);
    result = apply([{ ...baseSession, agent_status: "working", awaiting_input: true }], result.nextWaiting, notified);
    expect(result.play).toBe(true);
  });

  // The server bails on `inbox_dismissed_at || inbox_stashed_at` outright
  // (notifications.ts checkNeedsInput) and these two are documented mirrors, so
  // a set-aside session must not chime either. Behavior change: stashed
  // sessions used to chime here.
  it("stays silent for a STASHED session, matching the server's stand-down", () => {
    const notified = new Map<string, string>();

    let result = apply([{ ...baseSession, agent_status: "working", awaiting_input: false, inbox_stashed_at: 900 }], null, notified);
    result = apply([{ ...baseSession, agent_status: "working", awaiting_input: true, inbox_stashed_at: 900 }], result.nextWaiting, notified);
    expect(result.play).toBe(false);
    expect(notified.has("conv1")).toBe(false);
  });

  // Killed rows leave nextWaiting entirely (the `continue`), so a revival is
  // re-observed from scratch — no chime for a waiting episode that began while
  // the session was retired. Same shape as the dismiss path.
  // isSub (store) stands down on exactly what the server's push does — reason
  // "subagent" (is_subagent / parent link / workflow sub) and reason
  // "agent_spawned" (a spawner, or non-lead agent identity). A worktree is a
  // location, not a parent, so a human-started worktree session chimes.
  // ct-49429.
  function episode(overrides: Partial<InboxSession>) {
    const notified = new Map<string, string>();
    let result = apply([{ ...baseSession, ...overrides, agent_status: "working", awaiting_input: false }], null, notified);
    result = apply([{ ...baseSession, ...overrides, agent_status: "working", awaiting_input: true }], result.nextWaiting, notified);
    return result;
  }

  it("chimes for a human-started worktree session (cloud or local --isolated)", () => {
    const result = episode({ worktree_name: "cloud-d03aaa", worktree_branch: "codecast/cloud-d03aaa" });
    expect(result.play).toBe(true);
    expect(result.nextWaiting.get("conv1")).toBe(true);
  });

  it("chimes for a parked cloud row waiting on placement", () => {
    const result = episode({ cloud_placement: "pending", owner_device_id: "cloud-linux" });
    expect(result.play).toBe(true);
  });

  it.each([
    ["a parent-linked row", { parent_conversation_id: "p" }],
    ["an is_subagent row", { is_subagent: true }],
    ["a workflow sub", { is_workflow_sub: true }],
    ["a worktree worker spawned from inside a session", { worktree_name: "cloud-d03aaa", spawned_by_conversation_id: "lead" }],
    ["an agent-team teammate in a worktree", { worktree_name: "cloud-d03aaa", agent_name: "researcher", agent_team_name: "t", spawned_by_conversation_id: "lead" }],
    // New parity: a plain cast-spawn row with a spawner used to chime while the
    // push already stood down on it (reason agent_spawned).
    ["a plain cast-spawn row with a spawner", { spawned_by_conversation_id: "lead" }],
    ["a non-lead agent identity without a spawner", { agent_name: "researcher" }],
  ] as Array<[string, Partial<InboxSession>]>)("never chimes for %s", (_label, overrides) => {
    const result = episode(overrides);
    expect(result.play).toBe(false);
    expect(result.nextWaiting.get("conv1")).toBe(false);
  });

  it("chimes for the team lead (human-driven, no spawner)", () => {
    const result = episode({ agent_name: "team-lead", agent_team_name: "t" });
    expect(result.play).toBe(true);
  });

  it("stays silent for a fork / plan handoff while it answers to its parent", () => {
    // The parent link still holds it, so a handoff row stays silent — the same
    // verdict the push reaches (reason "subagent").
    const result = episode({ parent_conversation_id: "p", parent_message_uuid: "plan-handoff" });
    expect(result.play).toBe(false);
  });

  // A person took it over from its parent (parent_released_at): the wait is
  // theirs now, as the push decides, with the owners model or without.
  it("chimes for a child once a person released it from its parent", () => {
    expect(episode({ parent_conversation_id: "p", parent_message_uuid: "plan-handoff", parent_released_at: 5 }).play).toBe(true);
    expect(episode({ is_subagent: true, parent_conversation_id: "p", parent_released_at: 5 }).play).toBe(true);
    expect(episode({ is_subagent: true, parent_conversation_id: "p", spawned_by_conversation_id: "p", parent_released_at: 5 }).play).toBe(true);
  });

  // One rule under the owners model too: a released child is heard, and an
  // unreleased child or spawned peer stays silent, as before.
  it("under the owners model, a released child chimes and an unreleased child or spawned peer stays silent", () => {
    expect(episode({ owners_model: true, is_subagent: true, parent_conversation_id: "p" }).play).toBe(false);
    expect(episode({ owners_model: true, spawned_by_conversation_id: "lead" }).play).toBe(false);
    expect(episode({ owners_model: true, is_subagent: true, parent_conversation_id: "p", parent_released_at: 5 }).play).toBe(true);
  });

  it("does not chime on the sync right after a killed-and-waiting session is revived", () => {
    const notified = new Map<string, string>();

    let result = apply([{ ...baseSession, agent_status: "working", awaiting_input: true, inbox_killed_at: 900 }], null, notified);
    expect(result.nextWaiting.has("conv1")).toBe(false);

    result = apply([{ ...baseSession, agent_status: "working", awaiting_input: true }], result.nextWaiting, notified);
    expect(result.play).toBe(false);
  });
});

describe("stillWaiting", () => {
  it("holds while the episode stands and lets go once the person answers or sets it aside", () => {
    const waiting = { ...baseSession, _id: "convW", agent_status: "working", awaiting_input: true } as InboxSession;
    const prev = useInboxStore.getState().sessions;
    const put = (row: InboxSession) => useInboxStore.setState({ sessions: { ...prev, convW: row } });
    try {
      put(waiting);
      const key = "convW:5:awaiting_input";
      expect(stillWaiting(key)).toBe(true);
      // The person replied: the agent works on a new message.
      put({ ...waiting, awaiting_input: false, message_count: 6 });
      expect(stillWaiting(key)).toBe(false);
      // Waiting again later is a new episode, not the one the old chime was for.
      put({ ...waiting, message_count: 7 });
      expect(stillWaiting(key)).toBe(false);
      put({ ...waiting, inbox_dismissed_at: Date.now() });
      expect(stillWaiting(key)).toBe(false);
    } finally {
      useInboxStore.setState({ sessions: prev });
    }
  });
});

describe("requestAnsweredSince", () => {
  it("counts a request answered only when the session moved on after it was written", () => {
    const asked = 1_000;
    const prev = useInboxStore.getState().sessions;
    const put = (row: Partial<InboxSession>) => useInboxStore.setState({ sessions: { ...prev, convR: { ...baseSession, _id: "convR", ...row } as InboxSession } });
    try {
      // The request row arrived before the store heard the session stopped:
      // its status still reads working from before the request. Not answered.
      put({ agent_status: "working", agent_status_updated_at: asked - 500 });
      expect(requestAnsweredSince("convR", asked)).toBe(false);
      // Waiting on the person, as the request says.
      put({ agent_status: "working", awaiting_input: true, agent_status_updated_at: asked + 10 });
      expect(requestAnsweredSince("convR", asked)).toBe(false);
      // Answered: working again, on a status written well after the request.
      put({ agent_status: "working", agent_status_updated_at: asked + 30_000 });
      expect(requestAnsweredSince("convR", asked)).toBe(true);
      // A status a few seconds "after" may be a skewed daemon clock: not proof.
      put({ agent_status: "working", agent_status_updated_at: asked + 2_000 });
      expect(requestAnsweredSince("convR", asked)).toBe(false);
      // A pinned session waiting on a permission still owes its answer, though it never chimes.
      put({ agent_status: "permission_blocked", is_pinned: true, agent_status_updated_at: asked + 2_000 });
      expect(requestAnsweredSince("convR", asked)).toBe(false);
      // A session the store does not hold is never silenced on a guess.
      expect(requestAnsweredSince("convUnknown", asked)).toBe(false);
    } finally {
      useInboxStore.setState({ sessions: prev });
    }
  });
});
