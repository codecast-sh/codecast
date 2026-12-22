import { describe, expect, it } from "bun:test";
import { computeInboxMembership, sessionStructuralSig, type InboxSession } from "../inboxStore";
import { inboxEpoch } from "@codecast/shared/contracts";

// An expired temporary session (the server's sweep stamps temporary_expired_at) is held out of
// every list until its owner keeps it, so the web inbox must drop it the way the server's does.

const NOW = Date.now();
const EPOCH = inboxEpoch(NOW);
const cid = (n: number) => `j${String(n).padStart(31, "0")}`;
const row = (id: string, extra: Partial<InboxSession> = {}) =>
  ({ _id: id, session_id: `sess-${id.slice(-4)}`, title: "A real title", agent_type: "claude_code", updated_at: NOW, message_count: 4, status: "active", ...extra }) as InboxSession;

describe("an expired temporary session in the web inbox", () => {
  it("is not a member, and Keep (the stamp cleared) brings it back", () => {
    const temp = cid(1);
    const stays = cid(2);
    const expired = { [temp]: row(temp, { temporary_expired_at: NOW - 1000 }), [stays]: row(stays) };
    const gone = computeInboxMembership(expired, EPOCH);
    expect(gone.members.has(temp)).toBe(false);
    expect(gone.members.has(stays)).toBe(true);
    const kept = computeInboxMembership({ [temp]: row(temp, { temporary_expired_at: null }), [stays]: row(stays) }, EPOCH);
    expect(kept.members.has(temp)).toBe(true);
  });

  it("changes the structural signature, so a list that memoizes on it repaints when the stamp lands or clears", () => {
    const id = cid(3);
    expect(sessionStructuralSig(row(id, { temporary_expired_at: NOW }))).not.toBe(sessionStructuralSig(row(id)));
  });
});
