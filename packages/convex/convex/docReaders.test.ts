// Only a private huddle's board has readers (docs.readers), and it stays a board: the temporary delete check finds a doc
// shared by name by reading the boards (lib/temporaryFullTrace, the boards step). docReaders.guard.test.ts reads the source for the same two rules.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { grantRoomBoard } from "./callStage";
import { dmRoomKey } from "./callRooms";
import { row, setup, type World } from "./temporarySessions.testkit";

/** The board owner: in a team of their own, which the session's person is not in, with a private huddle open between the two of them. */
async function huddle(w: World) {
  const { host, room } = await w.t.run(async (ctx: any) => {
    const host = await ctx.db.insert("users", { name: "Host", email: "host@x.dev" });
    const team = await ctx.db.insert("teams", { name: "Elsewhere", invite_code: "ELSE", created_at: 1 });
    await ctx.db.insert("team_memberships", { user_id: host, team_id: team, role: "admin", joined_at: 1 });
    const room = dmRoomKey(String(host), String(w.me));
    const now = Date.now();
    await ctx.db.insert("call_room_state", { room_key: room, team_id: team, locked: true, locked_by: host, private: true });
    await ctx.db.insert("call_members", { room_key: room, team_id: team, user_id: host, user_name: "Host", joined_at: now, last_seen: now, muted: false, camera: false, sharing: false });
    await ctx.db.insert("transcripts", { room_key: room, team_id: team, started_by: host, status: "live", started_at: now, routes: [], last_seq: 0 });
    return { host, room };
  });
  const { doc_id } = await w.as(host).mutation(api.callStage.openCallBoard, { room_key: room });
  return { host, room, board: doc_id };
}
describe("what keeps readers on boards", () => {
  test("the board grant writes nothing on a doc that is not a board", async () => {
    const w = await setup();
    const h = await huddle(w);
    const note = await w.t.run((ctx: any) => row(ctx, "docs", { user_id: h.host, workspace: `user:${h.host}`, title: "Note", doc_type: "note", updated_at: 1, created_at: 1 }));
    await w.t.run((ctx: any) => ctx.db.patch(h.board, { readers: [] }));
    const transcript = await w.t.run(async (ctx: any) => (await ctx.db.query("transcripts").first())._id);
    await w.t.run((ctx: any) => ctx.db.patch(transcript, { board_doc_id: note }));
    await w.t.run((ctx: any) => grantRoomBoard(ctx, h.room, [w.me]));
    expect((await w.t.run((ctx: any) => ctx.db.get(note))).readers).toBeUndefined();
  });

  test("a board cannot be promoted to a plan, and a note still can", async () => {
    const w = await setup();
    const h = await huddle(w);
    await expect(w.as(h.host).mutation(api.docs.webPromoteToPlan, { doc_id: h.board })).rejects.toThrow(/A board cannot become a plan/);
    expect((await w.t.run((ctx: any) => ctx.db.get(h.board))).doc_type).toBe("board");
    const note = await w.t.run((ctx: any) => row(ctx, "docs", { user_id: h.host, workspace: `user:${h.host}`, title: "Note", doc_type: "note", updated_at: 1, created_at: 1, team_id: undefined }));
    const promoted = await w.as(h.host).mutation(api.docs.webPromoteToPlan, { doc_id: note });
    expect(promoted.plan_id).toBeDefined();
    expect((await w.t.run((ctx: any) => ctx.db.get(note))).doc_type).toBe("plan");
  });
});
