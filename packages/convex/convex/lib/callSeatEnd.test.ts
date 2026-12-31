import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "../testDb";
import { issueMediaGrant, MEMBER_TOKEN_SECONDS, standingSeat } from "./callSeatEnd";

const ROOM = "channel:c1";
function world() {
  const db = makeFakeDb({
    call_members: [{ _id: "m1", user_id: "u1", room_key: ROOM, team_id: "t1" }, { _id: "m2", user_id: "u1", room_key: "dm:u1:u2", team_id: "t1" }],
    call_media_grants: [{ _id: "g1", user_id: "u1", room_key: ROOM, team_id: "t1" }],
  });
  const jobs: Array<{ ms: number; args: any }> = [];
  return { db, jobs, ctx: { db, scheduler: { runAfter: async (ms: number, _fn: any, args: any) => { jobs.push({ ms, args }); } } } };
}

describe("standingSeat", () => {
  test("a seat that stands is returned untouched, and no seat is null", async () => {
    const w = world();
    expect(await standingSeat(w.ctx, "u1" as any, ROOM, async () => true)).toMatchObject({ _id: "m1" });
    expect(await standingSeat(w.ctx, "u9" as any, ROOM, async () => { throw new Error("nothing to ask about"); })).toBeNull();
    expect(w.jobs).toEqual([]);
  });

  test("one that no longer stands ends in this room alone, and its person is put out", async () => {
    const w = world();
    expect(await standingSeat(w.ctx, "u1" as any, ROOM, async () => false)).toBeNull();
    expect(w.db._tables.call_members.map((m: any) => m._id)).toEqual(["m2"]);
    expect(w.db._tables.call_media_grants).toEqual([]);
    expect(w.jobs).toEqual([{ ms: 0, args: { room_key: ROOM, user_id: "u1", tail: 0 } }]);
  });
});

test("issueMediaGrant replaces the room's earlier grant and looks again after the token has expired", async () => {
  const w = world();
  await issueMediaGrant(w.ctx, "u1" as any, ROOM, "t1" as any);
  const [grant, ...more] = w.db._tables.call_media_grants;
  expect(more).toEqual([]);
  expect(grant._id).not.toBe("g1");
  expect(grant).toMatchObject({ user_id: "u1", room_key: ROOM, team_id: "t1" });
  expect(w.jobs).toEqual([{ ms: (MEMBER_TOKEN_SECONDS + 60) * 1000, args: { grant_id: grant._id } }]);
});
