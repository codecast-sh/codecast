import { describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { deliverRoutes, dropDeadRoute, markRouteSent, readUnsent } from "./transcripts";
import { makeFakeDb } from "./testDb";

// deliverRoutes with a shared screen, over the fake db: the action's query and
// mutations run for real, only the send into the session is recorded.
describe("delivering the shared screen to the routes", () => {
  const segRows = () => [
    { _id: "s3", transcript_id: "t1", seq: 3, speaker_id: "u1", speaker_name: "Ada", text: "the build is red", t0: 1_000, t1: 2_000 },
    { _id: "s4", transcript_id: "t1", seq: 4, speaker_id: "u1", speaker_name: "Ada", text: "and the deploy waits", t0: 3_000, t1: 4_000 },
  ];
  const huddle = (routes: any[], over: Record<string, unknown> = {}) => ({
    _id: "t1",
    room_key: "channel:chan1",
    team_id: "team1",
    started_by: "ub",
    status: "live",
    started_at: 1_000,
    routes,
    last_seq: 4,
    ...over,
  });
  const route = (over: Record<string, unknown> = {}) => ({ kind: "session", target: "conv1", mode: "live", sent_seq: 2, added_by: "ub", ...over });
  const actionCtx = (rows: Record<string, any[]>) => {
    const db = makeFakeDb({
      users: [{ _id: "ua", name: "Ada" }, { _id: "ub", name: "Bo" }],
      conversations: [{ _id: "conv1", short_id: "conv1", title: "Fix the auth race", agent_type: "claude_code", user_id: "ua" }],
      transcript_segments: segRows(),
      call_agent_feeds: [],
      managed_sessions: [],
      ...rows,
    });
    const sends: any[] = [];
    const scheduler = { async runAfter() {} };
    const inner = { db, scheduler };
    const handlers: Record<string, (args: any) => Promise<any>> = {
      "transcripts:readUnsent": (args) => (readUnsent as any)._handler(inner, args),
      "transcripts:markRouteSent": (args) => (markRouteSent as any)._handler(inner, args),
      "transcripts:dropDeadRoute": (args) => (dropDeadRoute as any)._handler(inner, args),
      "transcripts:deliverToSession": async (args) => {
        sends.push(args);
      },
    };
    const run = (ref: any, args: any) => handlers[getFunctionName(ref)]!(args);
    return { db, scheduler, runQuery: run, runMutation: run, sends };
  };

  test("the shared screen rides the chunk: each frame beside its lines, as the message's images", async () => {
    // started_at 1_000: line 3 ends at 3_000, line 4 at 5_000.
    const screen = [
      { _id: "e0", transcript_id: "t1", at: 900, kind: "frame", names: "Cam", storage_id: "old" },
      { _id: "e1", transcript_id: "t1", at: 2_000, kind: "start", names: "Cam" },
      { _id: "e2", transcript_id: "t1", at: 4_000, kind: "frame", names: "Cam", storage_id: "img1" },
    ];
    const c = actionCtx({ transcripts: [huddle([route({ frames_at: 1_000 })], { short_id: "cl-9" })], call_share_frames: screen });
    await (deliverRoutes as any)._handler(c, { transcript_id: "t1", include_after_routes: false, reason: "flush" });
    expect(c.sends).toHaveLength(1);
    expect(c.sends[0].image_storage_ids).toEqual(["img1"]);
    expect(c.sends[0].body.split("\n\n").pop().split("\n")).toEqual([
      "[Screen] Cam is sharing a screen.",
      "**Ada**: the build is red",
      "[Screen] Cam's screen at cl-9@0:03: image 1 attached below.",
      "**Ada**: and the deploy waits",
    ]);
    expect(c.sends[0].client_id).toBe("t1:conv1:4:f4000");
    expect((await c.db.get("t1" as any)).routes[0]).toMatchObject({ sent_seq: 4, frames_at: 4_000 });

    // A frame with no words since goes on its own, as context.
    const quiet = actionCtx({
      transcripts: [huddle([route({ sent_seq: 4, frames_at: 4_000 })], { short_id: "cl-9" })],
      call_share_frames: [...screen, { _id: "e3", transcript_id: "t1", at: 9_000, kind: "frame", names: "Cam", storage_id: "img2" }],
    });
    await (deliverRoutes as any)._handler(quiet, { transcript_id: "t1", include_after_routes: false, reason: "flush" });
    expect(quiet.sends.map((s: any) => s.image_storage_ids)).toEqual([["img2"]]);
    expect((await quiet.db.get("t1" as any)).routes[0].frames_at).toBe(9_000);

    // A route the share feed never marked (an agent fed before any share, a
    // doc) gets the words and no pictures.
    const plain = actionCtx({ transcripts: [huddle([route()])], call_share_frames: screen });
    await (deliverRoutes as any)._handler(plain, { transcript_id: "t1", include_after_routes: false, reason: "flush" });
    expect(plain.sends[0].image_storage_ids).toBeUndefined();
    expect(plain.sends[0].body).not.toContain("[Screen]");
  });

});
