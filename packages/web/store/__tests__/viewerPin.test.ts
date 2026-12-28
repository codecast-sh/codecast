import { beforeEach, describe, expect, it } from "bun:test";
import { filterInboxScope, useInboxStore, type InboxSession } from "../inboxStore";

const baseSession: InboxSession = {
  _id: "conv1", session_id: "session-1", updated_at: Date.now() - 60_000, agent_type: "claude_code",
  message_count: 3, is_idle: true, has_pending: false,
};

describe("pinning a teammate's session", () => {
  const ME = "kd77bg600000000000000000000000me";
  const THEM = "kd7e0g100000000000000000000000bt";
  const THEIRS = "jx7theirs000000000000000000000aa";
  const row = () => useInboxStore.getState().sessions[THEIRS];
  beforeEach(() => {
    useInboxStore.setState({
      currentUser: { _id: ME } as any,
      pending: {},
      sessions: { [THEIRS]: { ...baseSession, _id: THEIRS, user_id: THEM, is_pinned: false } },
      conversations: { [THEIRS]: { _id: THEIRS, user_id: THEM } as any },
    });
  });

  it("is the viewer's own: it seats the row in their inbox and leaves the conversation's stamp alone", () => {
    useInboxStore.getState().pinSession(THEIRS);
    expect(row().is_pinned).toBe(true);
    expect(row().viewer_pinned_at).toBe(row().inbox_pinned_at!);
    expect((useInboxStore.getState().conversations[THEIRS] as any).inbox_pinned_at).toBeUndefined();
    expect(Object.keys(filterInboxScope(useInboxStore.getState().sessions, "mine", ME))).toEqual([THEIRS]);
    useInboxStore.getState().pinSession(THEIRS);
    expect(row()).toMatchObject({ is_pinned: false, viewer_pinned_at: null, inbox_pinned_at: null });
    expect(Object.keys(filterInboxScope(useInboxStore.getState().sessions, "mine", ME))).toEqual([]);
  });

  it("unpinned on another device, the pin goes here too", () => {
    useInboxStore.setState({ sessions: { [THEIRS]: { ...row(), is_pinned: true, inbox_pinned_at: 5, viewer_pinned_at: 5, owner_user_id: THEM } } });
    useInboxStore.getState().clearDisownedClaims([THEIRS]);
    expect(row()).toMatchObject({ is_pinned: false, viewer_pinned_at: null, inbox_pinned_at: null, owner_user_id: THEM });
  });

  it("a sibling window takes the pin as the viewer's own", () => {
    useInboxStore.getState().applyGestureBridge({ kind: "pin", id: THEIRS, pinned: true, pinnedAt: 7, foreign: true, ts: 7 });
    expect(row()).toMatchObject({ is_pinned: true, viewer_pinned_at: 7, inbox_pinned_at: 7 });
    expect((useInboxStore.getState().conversations[THEIRS] as any).inbox_pinned_at).toBeUndefined();
  });
});
