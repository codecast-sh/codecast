import { expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { fakeLivekit } from "./livekit.testkit";
import { authForToken } from "./calls";
import { checkMediaGrant, forgetMediaGrant, mediaGrant } from "./callMediaGrants";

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
