import { expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { fakeLivekit } from "./livekit.testkit";
import { authForToken } from "./calls";
import { afterSeatEnded, checkMediaGrant, forgetMediaGrant, mediaGrant, putOutMember } from "./callMediaGrants";

const ROOM = "dm:u1:u2";
const run = (fn: any) => fn._handler ?? fn.handler;

function world() {
  const db = makeFakeDb({
    teams: [{ _id: "t1", name: "T", features: { calls: true } }],
    users: [{ _id: "u1", name: "Sam" }, { _id: "u2", name: "Lee" }],
    team_memberships: [{ _id: "tm1", user_id: "u1", team_id: "t1" }, { _id: "tm2", user_id: "u2", team_id: "t1" }],
    call_members: [], call_media_grants: [], call_room_state: [], call_invites: [], call_knocks: [],
  });
  const scheduled: any[] = [];
  const as = (userId: string | null) => ({
    db,
    auth: { getUserIdentity: async () => (userId ? { subject: `${userId}|s`, tokenIdentifier: userId } : null) },
    scheduler: { runAfter: async (_ms: number, _fn: any, args: any) => { scheduled.push(args); } },
  });
  return { as, scheduled };
}

test("after JWT expiry a connected prewarm stays revocable until LiveKit confirms departure", async () => {
  const w = world();
  await run(authForToken)(w.as("u2"), { room_key: ROOM });
  const args = w.scheduled.pop();
  const ctx = {
    runQuery: (_fn: any, a: any) => run(mediaGrant)(w.as(null), a),
    runMutation: (_fn: any, a: any) => run(forgetMediaGrant)(w.as(null), a),
    scheduler: w.as(null).scheduler,
  };
  let listed = ["u2"];
  const lk = fakeLivekit(() => listed);
  try {
    await run(checkMediaGrant)(ctx, args);
    expect(w.scheduled).toEqual([args]);
    expect(await run(mediaGrant)(w.as(null), args)).toMatchObject({ user_id: "u2" });
    listed = [];
    await run(checkMediaGrant)(ctx, args);
    expect(await run(mediaGrant)(w.as(null), args)).toBeNull();
  } finally {
    lk.restore();
  }
});

test("a LiveKit outage through token expiry leaves a retry until removal or readmission", async () => {
  const w = world();
  const jobs = new Map<number, { ms: number; args: any }>();
  let id = 0;
  const ctx = {
    runMutation: (_fn: any, a: any) => run(afterSeatEnded)(w.as(null), a),
    scheduler: {
      runAfter: async (ms: number, _fn: any, args: any) => {
        jobs.set(++id, { ms, args });
        return id;
      },
      cancel: async (job: number) => { expect(jobs.delete(job)).toBe(true); },
    },
  };
  const lk = fakeLivekit(() => ["u2"]);
  const healthy = globalThis.fetch;
  try {
    let failures = 0;
    globalThis.fetch = (async () => {
      failures++;
      return new Response("unavailable", { status: 503 });
    }) as typeof fetch;
    let args = { room_key: ROOM, user_id: "u2", tail: 0 };
    let elapsed = 0;
    for (const delay of [5_000, 30_000, 120_000, 300_000, 600_000, 600_000, 600_000]) {
      await run(putOutMember)(ctx, args);
      expect(jobs.size).toBe(1);
      const job = jobs.get(id)!;
      expect(job.ms).toBe(delay);
      elapsed += job.ms;
      args = job.args;
      jobs.delete(id);
    }
    expect(failures).toBe(7);
    expect(elapsed).toBeGreaterThan(15 * 60_000);
    globalThis.fetch = healthy;
    await run(putOutMember)(ctx, args);
    expect(lk.calls.at(-1)).toBe("RemoveParticipant:u2");
    expect(jobs.size).toBe(0);

    // A duplicate retry after a genuine prewarm must leave the new connection alone.
    await run(authForToken)(w.as("u2"), { room_key: ROOM });
    const before = lk.calls.length;
    await run(putOutMember)(ctx, args);
    expect(lk.calls).toHaveLength(before);
    expect(jobs.size).toBe(0);
  } finally {
    lk.restore();
  }
});
