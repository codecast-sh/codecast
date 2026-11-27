import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetUndoStacks } from "@platform/engine";
import { declareViewNav } from "../viewNav";
import { computeVisualOrder, useInboxStore, type InboxSession } from "../inboxStore";

// ct-102411: closing the last Done row advanced the view into the Sleeping
// section, rows that by definition never ask for the person's eyes. The
// advance after a close must land on a row that wants attention (Needs you),
// never on a Sleeping one while such a row exists.
const ASK = "a".repeat(32);
const DONE = "d".repeat(32);
const SLEEP = "e".repeat(32);
const NOW = Date.now();
const owner = Symbol("close-last-done");

const row = (id: string, extra: Record<string, unknown>) =>
  ({ _id: id, session_id: `s-${id}`, title: `Row ${id[0]}`, agent_type: "claude_code", message_count: 8, updated_at: NOW - 3_600_000, last_heartbeat: NOW - 1000, ...extra }) as InboxSession;

const initialUser = (useInboxStore.getState() as any).currentUser;

describe("closing the last Done session", () => {
  beforeEach(() => {
    _resetUndoStacks();
    const rows = [
      row(ASK, { agent_status: "idle", thread_state_status: "blocked" }),
      row(DONE, { agent_status: "done" }),
      row(SLEEP, { agent_status: "dormant" }),
    ];
    declareViewNav("gesture"); // a raw write of the current session needs a declared source
    useInboxStore.setState({
      sessions: Object.fromEntries(rows.map((r) => [r._id, r])),
      conversations: Object.fromEntries(rows.map((r) => [r._id, { ...r }])),
      pending: {},
      currentSessionId: DONE,
      clientState: {},
      currentUser: initialUser,
    } as any);
    useInboxStore.getState()._setDispatch(async () => null, { owner });
  });
  afterEach(() => useInboxStore.getState()._clearDispatch(owner));

  test("does not move the view into a Sleeping session", () => {
    // Precondition: on screen the Done row sits directly above the Sleeping one.
    const order = computeVisualOrder(useInboxStore.getState() as any).map((s) => s._id);
    expect(order.indexOf(SLEEP)).toBe(order.indexOf(DONE) + 1);
    expect(order).toContain(ASK);

    useInboxStore.getState().closeSession(DONE);
    const landed = useInboxStore.getState().currentSessionId;
    expect(landed).not.toBe(SLEEP);
    expect(landed).toBe(ASK);
  });
});
