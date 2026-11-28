import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetUndoStacks, getUndoHistory } from "@platform/engine";
import { useInboxStore, type InboxSession } from "../inboxStore";
import { animatedCloseSessions } from "../undoActions";

// ct-103220: Close on a session whose agent is mid-turn sets it aside (a hidden
// stash, the agent keeps running) instead of stopping it. The receipt shown at
// the press is the Close's undo entry, and it must say so: that the session
// went to Stashed and that its agent is still running. A Close that stops the
// agent keeps the plain "Closed" receipt.
const IDLE = "a".repeat(32);
const BUSY = "b".repeat(32);
const NOW = Date.now();
const owner = Symbol("close-aside-receipt");

const row = (id: string, extra: Record<string, unknown> = {}) =>
  ({ _id: id, session_id: `s-${id}`, title: `Row ${id[0]}`, agent_type: "claude_code", message_count: 8, agent_status: "idle", updated_at: NOW - 3_600_000, last_heartbeat: NOW - 1000, ...extra }) as InboxSession;

const initialUser = (useInboxStore.getState() as any).currentUser;
function seed() {
  const rows = [row(IDLE), row(BUSY, { agent_status: "working", updated_at: NOW - 1000 })];
  useInboxStore.setState({
    sessions: Object.fromEntries(rows.map((r) => [r._id, r])),
    conversations: Object.fromEntries(rows.map((r) => [r._id, { ...r }])),
    pending: {},
    currentSessionId: null,
    clientState: {},
    currentUser: initialUser,
  } as any);
}

const labels = () => getUndoHistory().items.map((i) => i.label);

describe("Close receipt names a set-aside", () => {
  beforeEach(() => {
    _resetUndoStacks();
    seed();
    useInboxStore.getState()._setDispatch(async () => null, { owner });
  });
  afterEach(() => useInboxStore.getState()._clearDispatch(owner));

  test("closing a working session says it went to Stashed and its agent keeps running", async () => {
    await animatedCloseSessions([BUSY]);
    // Precondition: the close really set it aside rather than stopping it.
    expect((useInboxStore.getState().sessions[BUSY] as any).inbox_stashed_at).toBeGreaterThan(0);
    const label = labels()[0] ?? "";
    expect(label).toMatch(/stash|set aside/i);
    expect(label).toMatch(/running|keeps|still/i);
  });

  test("closing an idle session keeps the plain Closed receipt", async () => {
    await animatedCloseSessions([IDLE]);
    expect(labels()).toEqual(["Closed “Row a”"]);
  });
});
