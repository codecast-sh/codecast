import { describe, expect, test } from "bun:test";
import { fireAndForgetBirthFields } from "@codecast/shared/contracts";
import { __resetInboxPlacementCacheForTests, placeInboxRows, type InboxSession } from "../inboxStore";

// A Ship-it session (fire_and_forget) under its birth hide is in no list
// (shared placeProjectableRow → isFireAndForgetHidden). The web's row adapter
// dropped the flag, so these rows filed under Stashed (ct-112908).
const NOW = Date.now();
const BORN = NOW - 10 * 60_000;
const SHIP = "f".repeat(32);
const MINE = "m".repeat(32);

const row = (id: string, extra: Record<string, unknown>) =>
  ({ _id: id, session_id: `s-${id}`, title: id, agent_type: "claude_code", agent_status: "stopped", is_idle: true, message_count: 8, started_at: BORN, updated_at: NOW - 5_000, ...extra }) as InboxSession;

const place = (sessions: Record<string, InboxSession>) => {
  __resetInboxPlacementCacheForTests();
  return placeInboxRows({
    sessions, sessionsWithQueuedMessages: new Set(), pendingMessages: {}, pendingSessionCreates: {}, blockedReviveRequestedAt: {},
    clientState: { ui: { inbox_show_old: true, inbox_scope: "mine" } }, currentUser: null, currentSessionId: null,
  } as any, { now: NOW });
};
const ids = (rs: InboxSession[]) => rs.map((s) => s._id);

describe("a Ship-it session on the web", () => {
  test("under its birth hide it is hidden, not Stashed", () => {
    const placed = place({ [SHIP]: row(SHIP, { fire_and_forget: true, ...fireAndForgetBirthFields(BORN) }) });
    expect(placed.placements.get(SHIP)?.bucket).toBe("hidden");
    expect(ids(placed.stashed)).toEqual([]);
    expect(ids(placed.dismissed)).toEqual([]);
  });

  test("a person's own stash afterwards lists it under Stashed", () => {
    const placed = place({ [MINE]: row(MINE, { fire_and_forget: true, ...fireAndForgetBirthFields(BORN), inbox_stashed_at: NOW - 60_000 }) });
    expect(ids(placed.stashed)).toEqual([MINE]);
  });
});
