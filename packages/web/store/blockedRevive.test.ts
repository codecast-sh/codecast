import { describe, expect, it } from "bun:test";
import { settingsDataKey } from "../lib/settingsData";
import {
  freshReviveRequestIds,
  reviveStampsOf,
  showsBlockedBadge,
  BLOCKED_REVIVE_TTL_MS,
} from "./inboxStore";
import { placeSections } from "./__tests__/placeTestHarness";

// Regression: the blocked-sessions banner's continue/switch actions must render
// locally the moment the user clicks. pending_api_error is server-derived (it
// clears only after the agent resumes and its output syncs back), so the
// optimistic signal is a separate revive stamp — classification folds fresh
// stamps into the in-flight set (blocked → WORKING instantly), and an expired
// stamp lets the still-set server flag honestly resurface.

const NOW = Date.now();

function mk(over: Partial<any>): any {
  return {
    _id: over._id || "c1",
    session_id: over._id || "c1",
    agent_type: "claude_code",
    message_count: 5,
    started_at: NOW - 60 * 60 * 1000,
    updated_at: NOW,
    pending_api_error: true,
    pending_api_error_kind: "limit",
    ...over,
  };
}

function bucketsOf(sessions: any[], reviveRequestedAt?: Record<string, number>) {
  const map: Record<string, any> = {};
  for (const s of sessions) map[s._id] = s;
  const { working, needsInput } = placeSections(map, new Set(), undefined, {
    reviveRequestedAt,
  });
  return {
    working: working.map((s) => s._id),
    needsInput: needsInput.map((s) => s._id),
  };
}

describe("placeSections — blocked-banner revive stamps (the revive overlay)", () => {
  it("files a blocked session under needs-input with no stamp", () => {
    const { working, needsInput } = bucketsOf([mk({ _id: "blocked" })]);
    expect(needsInput).toContain("blocked");
    expect(working).not.toContain("blocked");
  });

  it("moves a blocked session to working while its revive stamp is fresh", () => {
    const { working, needsInput } = bucketsOf(
      [mk({ _id: "reviving" })],
      { reviving: NOW - 5_000 },
    );
    expect(working).toContain("reviving");
    expect(needsInput).not.toContain("reviving");
  });

  it("lets the blocked state resurface once the stamp expires", () => {
    const { working, needsInput } = bucketsOf(
      [mk({ _id: "failed" })],
      { failed: NOW - (BLOCKED_REVIVE_TTL_MS + 5_000) },
    );
    expect(needsInput).toContain("failed");
    expect(working).not.toContain("failed");
  });

  it("only lifts the stamped session, not its blocked siblings", () => {
    const { working, needsInput } = bucketsOf(
      [mk({ _id: "reviving" }), mk({ _id: "still-blocked" })],
      { reviving: NOW - 5_000 },
    );
    expect(working).toContain("reviving");
    expect(needsInput).toContain("still-blocked");
  });
});

describe("freshReviveRequestIds", () => {
  it("returns only stamps inside the TTL window", () => {
    const ids = freshReviveRequestIds(
      {
        fresh: NOW - 1_000,
        expired: NOW - (BLOCKED_REVIVE_TTL_MS + 1_000),
      },
      NOW,
    );
    expect(ids.has("fresh")).toBe(true);
    expect(ids.has("expired")).toBe(false);
  });

  it("handles a missing map", () => {
    expect(freshReviveRequestIds(undefined, NOW).size).toBe(0);
  });
});

// Regression: the amber chip on the session row read ONLY the server's
// pending_api_error, so pressing "Restart & continue all N" moved the
// count and the banner but left every row still wearing "login" until the
// daemon had killed, restarted and resynced each session.
describe("showsBlockedBadge", () => {
  it("shows the chip on a blocked session nobody has acted on", () => {
    expect(showsBlockedBadge(true, false, undefined, NOW)).toBe(true);
  });

  it("never shows it on a session that isn't blocked", () => {
    expect(showsBlockedBadge(false, false, undefined, NOW)).toBe(false);
    expect(showsBlockedBadge(undefined, false, undefined, NOW)).toBe(false);
  });

  it("drops it while a message of the user's is still in the outbox", () => {
    expect(showsBlockedBadge(true, true, undefined, NOW)).toBe(false);
  });

  it("drops it on a fresh revive stamp", () => {
    expect(showsBlockedBadge(true, false, NOW - 5_000, NOW)).toBe(false);
  });

  it("brings it back once the stamp expires", () => {
    expect(showsBlockedBadge(true, false, NOW - (BLOCKED_REVIVE_TTL_MS + 1_000), NOW)).toBe(true);
  });
});

describe("reviveStampsOf", () => {
  const row = (extra: object = {}) => ({ pending_api_error: true, pending_api_error_kind: "limit", ...extra });
  const state = (devices: object[], extra: object = {}) => ({
    currentUser: { _id: "me" },
    settingsData: { [settingsDataKey("accountProfiles", "me")!]: { value: { devices } } },
    blockedReviveRequestedAt: { stamped: NOW - 5_000, old: NOW - BLOCKED_REVIVE_TTL_MS - 1 } as Record<string, number>,
    sessions: { queued: row(), review: row({ pending_api_error_kind: "safety" }), recovered: row({ pending_api_error: false }), old: row() },
    ...extra,
  });

  it("a blocked session an online machine still queues stays in flight past the stamp", () => {
    const stamps = reviveStampsOf(state([{ waiting_seen_at: NOW, waiting_for_restart: ["queued", "old"] }]));
    expect([...freshReviveRequestIds(stamps, NOW)].sort()).toEqual(["old", "queued", "stamped"]);
    expect(showsBlockedBadge(true, false, stamps.old, NOW)).toBe(false);
  });

  it("each beat renews the queue, and a machine that dies lets it age out with no push from the server", () => {
    const later = NOW + 60 * 60_000;
    const beating = reviveStampsOf(state([{ waiting_seen_at: later, waiting_for_restart: ["queued"] }]));
    expect(showsBlockedBadge(true, false, beating.queued, later)).toBe(false);
    // The same rows, read after two minutes of silence.
    expect(showsBlockedBadge(true, false, beating.queued, later + BLOCKED_REVIVE_TTL_MS)).toBe(true);
    expect(freshReviveRequestIds(beating, later + BLOCKED_REVIVE_TTL_MS).size).toBe(0);
  });

  it("a click newer than the machine's last beat keeps its own stamp", () => {
    const stamps = reviveStampsOf(state([{ waiting_seen_at: NOW - 60_000, waiting_for_restart: ["stamped"] }], { sessions: { stamped: row() } }));
    expect(stamps.stamped).toBe(NOW - 5_000);
  });

  it("an offline machine's queue, a safety stop and a recovered session are not in flight", () => {
    const stamps = reviveStampsOf(state([
      { waiting_seen_at: NOW - BLOCKED_REVIVE_TTL_MS, waiting_for_restart: ["old"] },
      { waiting_seen_at: NOW, waiting_for_restart: ["review", "recovered"] },
    ]));
    expect([...freshReviveRequestIds(stamps, NOW)]).toEqual(["stamped"]);
  });

  it("hands back the same object until an input changes, and the store's own with no queue", () => {
    const s = state([{ waiting_seen_at: NOW, waiting_for_restart: ["queued"] }]);
    // A usage reading replaces the account rows and leaves the queue alone.
    const reread = { ...s, settingsData: structuredClone(s.settingsData) };
    expect(reviveStampsOf(reread)).toBe(reviveStampsOf(s));
    const none = state([{ online: true }]);
    expect(reviveStampsOf(none)).toBe(none.blockedReviveRequestedAt);
  });

  it("reads the queue once per publish however many cards ask, and again when a row changes", () => {
    let reads = 0;
    const s = state([{ waiting_seen_at: NOW, waiting_for_restart: ["queued", "old"] }]);
    const counted = (sessions: Record<string, any>) => new Proxy(sessions, { get: (t, k) => { reads++; return t[k as string]; } });
    const publish = { ...s, sessions: counted(s.sessions) };
    const first = reviveStampsOf(publish);
    const once = reads;
    for (let card = 0; card < 50; card++) expect(reviveStampsOf(publish)).toBe(first);
    expect(reads).toBe(once);
    // A heartbeat mints a new collection and changes no answer; a recovery does.
    expect(reviveStampsOf({ ...publish, sessions: { ...s.sessions } })).toBe(first);
    const recovered = reviveStampsOf({ ...publish, sessions: { ...s.sessions, queued: row({ pending_api_error: false }) } });
    expect(recovered.queued).toBeUndefined();
    expect(recovered.old).toBe(NOW);
  });
});
