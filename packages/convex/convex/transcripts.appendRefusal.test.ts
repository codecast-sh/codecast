import { describe, expect, test } from "bun:test";
import { appendSegments } from "./transcripts";
import { makeFakeDb } from "./testDb";

// ct-106767 / eg-6168: a huddle's scribe window can lose its job to another
// participant (start() adopts an orphaned run and reassigns started_by), or
// the transcript can end under it. Its next appendSegments is then not a
// server error: the server answers with a plain refusal, writes nothing and
// leaves the line count alone, so the window can stop instead of retrying a
// throw every second.
describe("appendSegments from a window that no longer owns the transcript", () => {
  const transcript = (over: Record<string, unknown> = {}) => ({
    _id: "t1",
    room_key: "dm:ua:ub",
    team_id: "team1",
    started_by: "ub", // adopted by ub; ua's window still thinks it scribes
    status: "live",
    started_at: 1_000,
    routes: [],
    last_seq: 4,
    ...over,
  });
  const ctx = (rows: any[]) => ({
    db: makeFakeDb({ transcripts: rows, transcript_segments: [] }),
    auth: { async getUserIdentity() { return { subject: "ua|session" }; } },
    scheduler: { async runAfter() {} },
  });
  const args = {
    transcript_id: "t1",
    segments: [{ speaker_id: "ua", speaker_name: "Ana", text: "still talking", t0: 0, t1: 1000 }],
  };
  const append = (c: any) => (appendSegments as any)._handler(c, args);

  for (const [name, row] of [
    ["taken over by another participant", transcript()],
    ["ended", transcript({ started_by: "ua", status: "ended" })],
  ] as const) {
    test(`refuses without throwing when the transcript was ${name}`, async () => {
      const c = ctx([row]);
      const result = await append(c); // throws "Transcript not found" today
      expect(typeof result?.last_seq).not.toBe("number");
      expect(await c.db.query("transcript_segments").collect()).toHaveLength(0);
      expect((await c.db.get("t1" as any)).last_seq).toBe(4);
    });
  }

  test("the owner's write still lands on the next line", async () => {
    const c = ctx([transcript({ started_by: "ua" })]);
    expect((await append(c)).last_seq).toBe(5);
  });
});
