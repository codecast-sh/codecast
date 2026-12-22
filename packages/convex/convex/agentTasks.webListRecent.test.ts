// The phone's trigger feed: every armed trigger and only the most recent
// finished ones, never a busy account's whole history.
import { expect, test } from "bun:test";
import { makeFakeDb, schemaIndexes } from "./testDb";
import schema from "./schema";
import { armedAndRecentlyFinished, RUN_CONVERSATION_READS, withResolvedRunConversations } from "./agentTasks";

const USER = "user_1" as any;
const row = (n: number, status: string, user = USER) => ({ _id: `t${n}`, _creationTime: n, user_id: user, status, retry_count: 0 });

test("returns every armed trigger and the newest finished ones up to the limit", async () => {
  const rows = [
    row(1, "completed"), row(2, "failed"), row(3, "scheduled"), row(4, "completed"),
    row(5, "cancelled"), row(6, "paused"), row(7, "completed"), row(8, "running"),
    row(9, "scheduled", "user_2"), row(10, "completed", "user_2"),
  ];
  const db = makeFakeDb({ agent_tasks: rows }, { indexes: schemaIndexes(schema) });
  const ids = (await armedAndRecentlyFinished({ db }, USER, 3)).map((t: any) => t._id);
  expect(ids.slice(0, 3).sort()).toEqual(["t3", "t6", "t8"]);
  expect(ids.slice(3)).toEqual(["t7", "t5", "t4"]);
});

test("a zero limit returns only the armed triggers", async () => {
  const db = makeFakeDb({ agent_tasks: [row(1, "completed"), row(2, "scheduled")] }, { indexes: schemaIndexes(schema) });
  expect((await armedAndRecentlyFinished({ db }, USER, 0)).map((t: any) => t._id)).toEqual(["t2"]);
});

// The triggers page reads the whole history. On one account that was ~9,600
// rows naming over 4,000 conversations, and every load failed Convex's
// 4,096-read limit (2026-12-21).
test("a long history stays under the read limit, and titles go to armed triggers then the newest finished", async () => {
  const N = 5000;
  const conversations = Array.from({ length: N }, (_, n) => ({ _id: `c${n}`, user_id: USER, session_id: `s${n}`, title: `Run ${n}` }));
  // The one armed trigger is the oldest row, and its last run is a raw session uuid.
  const tasks = Array.from({ length: N }, (_, n) => n === 0
    ? { ...row(0, "scheduled"), last_run_session_uuid: "s0" }
    : { ...row(n, "completed"), last_run_conversation_id: `c${n}` });
  const db = makeFakeDb({ agent_tasks: tasks, conversations }, { indexes: schemaIndexes(schema) });
  let reads = 0;
  const counting = {
    get: (id: any) => { reads++; return db.get(id); },
    query: (table: any) => { reads++; return db.query(table); },
  };
  const out = await withResolvedRunConversations({ db: counting } as any, USER, tasks as any);

  expect(reads).toBe(RUN_CONVERSATION_READS);
  expect(reads).toBeLessThan(4096);
  expect(out.map((t: any) => t._id)).toEqual(tasks.map((t) => t._id));
  expect(out[0]).toMatchObject({ last_run_conversation_id: "c0", last_run_conversation_title: "Run 0" });
  expect(out[N - 1]!.last_run_conversation_title).toBe(`Run ${N - 1}`);
  // Past the budget a row keeps its link and goes without the title.
  expect(out[1]).toMatchObject({ last_run_conversation_id: "c1" });
  expect(out[1]!.last_run_conversation_title).toBeUndefined();
});
