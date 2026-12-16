import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { SCRIBE_BEAT_MS, SCRIBE_LEASE_MS } from "@codecast/shared/contracts";
import { heartbeat, joinRoom } from "./calls";
import { appendSegments, getLive, start } from "./transcripts";
import { scribeBeat } from "./transcriptLease";
import { makeFakeDb } from "./testDb";

const call = (fn: any, ctx: any, args: any = {}) => fn._handler(ctx, args);
const ROOM = "channel:channel";

function setup() {
  const users = ["u0", "u1"].map((id, i) => ({ _id: id, name: `Member ${i}` }));
  const db = makeFakeDb({
    teams: [{ _id: "team", features: { calls: true, chat: true } }],
    users,
    team_memberships: users.map((u, i) => ({ _id: `tm${i}`, team_id: "team", user_id: u._id })),
    chat_channels: [{ _id: "channel", team_id: "team", name: "design", kind: "public" }],
    chat_channel_members: users.map((u, i) => ({ _id: `cm${i}`, channel_id: "channel", user_id: u._id })),
  });
  const as = (userId: string) => ({
    db,
    auth: { getUserIdentity: async () => ({ subject: `${userId}|session`, tokenIdentifier: userId }) },
    scheduler: { runAfter: async (_ms: number, fn: any) => getFunctionName(fn) },
  });
  return { db, as };
}

afterEach(() => setSystemTime());

// cl-286, replayed: u0's desktop scribes; u0 moves the call to their phone,
// which keeps u0's seat beating but never scribes. Before the scribe lease the
// room went 19 minutes without a word, until u0 hung up.
describe("the scribe lease", () => {
  test("a scribe whose user stays seated on a non-scribing device is adopted once its beat lapses", async () => {
    let now = Date.UTC(2026, 11, 16, 18, 0, 0);
    setSystemTime(new Date(now));
    const advance = (ms: number) => setSystemTime(new Date((now += ms)));
    const s = setup();
    await call(joinRoom, s.as("u0"), { room_key: ROOM, muted: false });
    await call(joinRoom, s.as("u1"), { room_key: ROOM, muted: false });

    const first = await call(start, s.as("u0"), { room_key: ROOM, auto: true });
    expect(first.role).toBe("scribe");
    const id = first.transcript_id;
    await call(appendSegments, s.as("u0"), { transcript_id: id, segments: [{ speaker_id: "u0", speaker_name: "Member 0", text: "before the move", t0: 0, t1: 500 }] });

    // The desktop beats while transcribing: u1 stays an observer throughout.
    for (let i = 0; i < 6; i++) {
      advance(SCRIBE_BEAT_MS);
      await call(scribeBeat, s.as("u0"), { transcript_id: id });
      await call(heartbeat, s.as("u0"), { room_key: ROOM });
      await call(heartbeat, s.as("u1"), { room_key: ROOM });
      expect((await call(start, s.as("u1"), { room_key: ROOM, auto: true })).role).toBe("observer");
    }

    // The call moves to u0's phone: the seat keeps beating, the scribe does not.
    const lastBeat = (await call(getLive, s.as("u1"), { room_key: ROOM })).scribe_beat_at;
    expect(lastBeat).toBe(now);
    advance(SCRIBE_LEASE_MS - 1_000);
    await call(heartbeat, s.as("u0"), { room_key: ROOM });
    await call(heartbeat, s.as("u1"), { room_key: ROOM });
    expect((await call(start, s.as("u1"), { room_key: ROOM, auto: true })).role).toBe("observer");

    advance(2_000);
    const adopted = await call(start, s.as("u1"), { room_key: ROOM, auto: true });
    expect(adopted).toMatchObject({ transcript_id: id, existing: true, role: "scribe" });
    const live = await call(getLive, s.as("u0"), { room_key: ROOM });
    expect(String(live.started_by)).toBe("u1");
    expect(live.scribe_beat_at).toBe(now);

    // The old scribe can neither beat nor write into the run it lost.
    await expect(call(scribeBeat, s.as("u0"), { transcript_id: id })).rejects.toThrow(/not found/);
    await expect(call(appendSegments, s.as("u0"), { transcript_id: id, segments: [{ speaker_id: "u0", speaker_name: "Member 0", text: "late", t0: 1, t1: 2 }] })).rejects.toThrow();

    // The new scribe's words continue the same record and numbering.
    await call(appendSegments, s.as("u1"), { transcript_id: id, segments: [{ speaker_id: "u0", speaker_name: "Member 0", text: "after the move", t0: adopted.elapsed_ms, t1: adopted.elapsed_ms + 500 }] });
    const segs = s.db._tables.transcript_segments.filter((r: any) => r.transcript_id === id).map((r: any) => [r.seq, r.text]);
    expect(segs).toEqual([[1, "before the move"], [2, "after the move"]]);
    expect(s.db._tables.transcripts.filter((t: any) => t.room_key === ROOM)).toHaveLength(1);
  });

  async function seated() {
    const now = Date.now();
    setSystemTime(new Date(now));
    const s = setup();
    await call(joinRoom, s.as("u0"), { room_key: ROOM, muted: false });
    await call(joinRoom, s.as("u1"), { room_key: ROOM, muted: false });
    return { s, now };
  }

  test("a record from before the lease has no beat and keeps the seat rule", async () => {
    const { s } = await seated();
    const first = await call(start, s.as("u0"), { room_key: ROOM, auto: true });
    await s.db.patch(first.transcript_id, { scribe_beat_at: undefined });
    setSystemTime(new Date(Date.now() + SCRIBE_LEASE_MS * 2));
    await call(heartbeat, s.as("u0"), { room_key: ROOM });
    await call(heartbeat, s.as("u1"), { room_key: ROOM });
    expect((await call(start, s.as("u1"), { room_key: ROOM, auto: true })).role).toBe("observer");
  });

  test("every grant of the seat starts the lease fresh, so a reload is never an orphan", async () => {
    const { s, now } = await seated();
    const first = await call(start, s.as("u0"), { room_key: ROOM, auto: true });
    const row = () => s.db._tables.transcripts.find((t: any) => t._id === first.transcript_id);
    expect(row().scribe_beat_at).toBe(now);
    setSystemTime(new Date(now + SCRIBE_LEASE_MS + 1_000));
    expect((await call(start, s.as("u0"), { room_key: ROOM, auto: true })).role).toBe("scribe");
    expect(row().scribe_beat_at).toBe(now + SCRIBE_LEASE_MS + 1_000);
    expect(String(row().started_by)).toBe("u0");
  });
});
