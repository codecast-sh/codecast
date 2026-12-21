import { describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { joinRoom } from "./calls";
import { getLive, start } from "./transcripts";
import { beginRoomRun } from "./callRecordingStart";
import { makeFakeDb } from "./testDb";

const call = (fn: any, ctx: any, args: any = {}) => fn._handler(ctx, args);
const ROOM = "dm:u0:u1";
describe("repro", () => {
  test("open record in a dm", async () => {
    const users = ["u0", "u1"].map((id, i) => ({ _id: id, name: `Member ${i}` }));
    const db = makeFakeDb({
      teams: [{ _id: "team", features: { calls: true, chat: true } }],
      users,
      team_memberships: users.map((u, i) => ({ _id: `tm${i}`, team_id: "team", user_id: u._id })),
    });
    const as = (userId: string) => ({
      db,
      auth: { getUserIdentity: async () => ({ subject: `${userId}|session`, tokenIdentifier: userId }) },
      scheduler: { runAfter: async (_ms: number, fn: any) => getFunctionName(fn) },
    });
    await call(joinRoom, as("u0"), { room_key: ROOM, muted: false });
    await beginRoomRun(as("u0"), { roomKey: ROOM, teamId: "team" as any, userId: "u0" as any, now: Date.now(), reason: "default" });
    await call(joinRoom, as("u1"), { room_key: ROOM, muted: false });
    console.log(await call(getLive, as("u1"), { room_key: ROOM, tail: 1 }));
    const r = await call(start, as("u1"), { room_key: ROOM, auto: true });
    console.log(r);
    expect(r.role).toBe("scribe");
  });
});
