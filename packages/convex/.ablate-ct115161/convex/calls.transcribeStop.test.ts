// A stop belongs to the huddle it was pressed in. A DM's room key is the same
// for every huddle between the same two people, so a stop that outlived its
// huddle would silence all of their later ones (ct-106985). The room's state
// row is the switch: a reload inside the grace is the same huddle and keeps
// it, a room empty past the grace starts the next huddle transcribing.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { HUDDLE_GRACE_MS } from "./lib/huddleGrace";

describe("a transcription stop lasts for its own huddle", () => {
  let clock: ReturnType<typeof spyOn>;
  let now = 1_800_000_000_000;
  beforeEach(() => {
    now = 1_800_000_000_000;
    clock = spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => clock.mockRestore());

  async function world() {
    const t = convexTest(schema, allModules);
    const ids = await t.run(async (ctx) => {
      const team = await ctx.db.insert("teams", { name: "T", features: { calls: true } } as any);
      const a = await ctx.db.insert("users", { name: "Ada" } as any);
      const b = await ctx.db.insert("users", { name: "Bo" } as any);
      for (const u of [a, b]) {
        await ctx.db.insert("team_memberships", { team_id: team, user_id: u, role: "member", joined_at: now } as any);
        await ctx.db.patch(u, { team_id: team, active_team_id: team } as any);
      }
      return { team, a, b };
    });
    const room = `dm:${[String(ids.a), String(ids.b)].sort().join(":")}`;
    const as = (u: string) => t.withIdentity({ subject: `${u}|session`, tokenIdentifier: u });
    const A = as(String(ids.a));
    const B = as(String(ids.b));
    const roomState = () =>
      t.run(async (ctx) =>
        ctx.db.query("call_room_state").withIndex("by_room", (q) => q.eq("room_key", room)).first(),
      );
    const bothIn = async () => {
      await A.mutation(api.calls.joinRoom, { room_key: room, deliberate: true });
      await B.mutation(api.calls.joinRoom, { room_key: room, deliberate: true });
    };
    const bothOut = async () => {
      await A.mutation(api.calls.leaveRoom, { room_key: room });
      await B.mutation(api.calls.leaveRoom, { room_key: room });
    };
    return { t, room, A, B, roomState, bothIn, bothOut };
  }

  test("stop, room empty past the grace, rejoin: the auto start transcribes", async () => {
    const w = await world();
    await w.bothIn();
    const first = await w.A.mutation(api.transcripts.start, { room_key: w.room, auto: true });
    expect(first.role).toBe("scribe");
    await w.B.mutation(api.calls.setRoomTranscribeOff, { room_key: w.room, off: true });
    expect((await w.roomState())?.transcribe_off).toBe(true);
    // While the stop holds, no window's auto start gets through.
    expect((await w.A.mutation(api.transcripts.start, { room_key: w.room, auto: true })).role).toBe("off");

    await w.bothOut();
    now += HUDDLE_GRACE_MS + 1_000;
    await w.bothIn();

    expect((await w.roomState())?.transcribe_off).toBeFalsy();
    const next = await w.A.mutation(api.transcripts.start, { room_key: w.room, auto: true });
    expect(next.role).toBe("scribe");
    expect(next.transcript_id).not.toBeNull();
    expect(next.transcript_id).not.toBe(first.transcript_id);
    // What every seated client's auto-scribe reads (liveRooms.transcribe_off)
    // says the same thing the server just did.
    const live = await w.A.query(api.calls.getLiveRooms, {});
    expect(live.find((r: any) => r.room_key === w.room)?.transcribe_off).toBe(false);
  });

  test("a reload inside the grace is the same huddle: the stop still holds", async () => {
    const w = await world();
    await w.bothIn();
    await w.A.mutation(api.transcripts.start, { room_key: w.room, auto: true });
    await w.B.mutation(api.calls.setRoomTranscribeOff, { room_key: w.room, off: true });

    await w.bothOut();
    now += HUDDLE_GRACE_MS - 30_000;
    await w.bothIn();

    expect((await w.roomState())?.transcribe_off).toBe(true);
    expect((await w.A.mutation(api.transcripts.start, { room_key: w.room, auto: true })).role).toBe("off");
    const live = await w.A.query(api.calls.getLiveRooms, {});
    expect(live.find((r: any) => r.room_key === w.room)?.transcribe_off).toBe(true);
  });

  test("a stop left on a room before rooms were stamped empty clears on the next huddle", async () => {
    // Prod holds such a row: transcribe_off, no emptied_at, nobody seated.
    const w = await world();
    await w.t.run(async (ctx) => {
      const team = (await ctx.db.query("teams").first())!._id;
      const by = (await ctx.db.query("users").first())!._id;
      await ctx.db.insert("call_room_state", {
        room_key: w.room, team_id: team, locked: false, locked_by: by,
        transcribe_off: true, transcribe_off_at: now - 90 * 86_400_000, updated_at: now - 90 * 86_400_000,
      } as any);
    });
    await w.bothIn();
    expect((await w.roomState())?.transcribe_off).toBeFalsy();
    expect((await w.A.mutation(api.transcripts.start, { room_key: w.room, auto: true })).role).toBe("scribe");
  });
});
