import { describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { setSummary } from "./transcripts";
import { backfillNotes, setNotes } from "./callNotesRun";
import { makeFakeDb } from "./testDb";

const call = (fn: any, c: any, args: any) => (fn as any)._handler(c, args);
const row = (over: Record<string, unknown> = {}) => ({
  _id: "t1",
  room_key: "rec:9f8e7d6c-1234-4abc-9def-0123456789ab",
  team_id: "team1",
  started_by: "ua",
  status: "ended",
  started_at: 1_000,
  ended_at: 1_000 + 12 * 60_000,
  summary_status: "pending",
  short_id: "cl-7",
  routes: [],
  last_seq: 3,
  ...over,
});
const ctx = (rows: any[]) => {
  const scheduled: { name: string; args: any }[] = [];
  return {
    db: makeFakeDb({ transcripts: rows, transcript_segments: [], users: [], push_outbox: [], call_recordings: [] }),
    scheduler: {
      async runAfter(_d: number, reference: unknown, args: any) {
        scheduled.push({ name: getFunctionName(reference as any), args });
      },
    },
    _notes: () => scheduled.filter((s) => s.name === "callNotesRun:generateNotes").map((s) => s.args),
  };
};

describe("the full notes follow the summary", () => {
  test("a written summary schedules them once and marks them pending", async () => {
    const c = ctx([row()]);
    const verdict = { transcript_id: "t1", summary_status: "done", title: "Rollout", summary: "They shipped.", action_items: [] };
    await call(setSummary, c, verdict);
    await call(setSummary, c, verdict);
    expect(c._notes()).toEqual([{ transcript_id: "t1" }]);
    expect((await c.db.get("t1")).notes_status).toBe("pending");
  });

  test("a failed, skipped or rolling summary owes none", async () => {
    for (const args of [{ summary_status: "failed" }, { summary_status: "skipped" }, { summary_status: "done", rolling: true, summary: "so far" }]) {
      const c = ctx([row(args.rolling ? { status: "live" } : {})]);
      await call(setSummary, c, { transcript_id: "t1", ...args });
      expect(c._notes()).toHaveLength(0);
    }
  });

  test("a finished run stores its notes and status", async () => {
    const c = ctx([row({ notes_status: "pending" })]);
    const notes = { brief: "b", overview: "o", topics: [], decisions: [], open_questions: [], disagreements: [], facts: [] };
    await call(setNotes, c, { transcript_id: "t1", notes_status: "done", notes });
    expect(await c.db.get("t1")).toMatchObject({ notes_status: "done", notes });
  });
});

test("the backfill is a dry run until told otherwise", async () => {
  const c = ctx([row({ summary_status: "done" })]);
  expect(await call(backfillNotes, c, { call: "cl-7" })).toEqual({ dryRun: true, calls: ["cl-7"], done: true });
  expect(c._notes()).toHaveLength(0);
  await call(backfillNotes, c, { call: "cl-7", dryRun: false });
  expect(c._notes()).toEqual([{ transcript_id: "t1" }]);
});

test("a backfill since a time reads one page and owes only calls without notes", async () => {
  const rows = [row({ _id: "t1", summary_status: "done", _creationTime: 10 }), row({ _id: "t2", short_id: "cl-8", summary_status: "done", notes: {}, _creationTime: 20 })];
  const c = ctx(rows);
  const res = await call(backfillNotes, c, { since: 0 });
  expect(res).toMatchObject({ dryRun: true, calls: ["cl-7"], done: true });
});
