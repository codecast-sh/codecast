// The phone's trigger feed: every armed trigger and only the most recent
// finished ones, never a busy account's whole history.
import { expect, test } from "bun:test";
import { makeFakeDb, schemaIndexes } from "./testDb";
import schema from "./schema";
import { FINISHED_HISTORY_CAP } from "@codecast/shared/contracts";
import { armedAndRecentlyFinished, RUN_CONVERSATION_READS, webList } from "./agentTasks";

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

// The triggers page asks for the history without a limit. One account's ~9,600
// rows named over 4,000 conversations, and every load failed Convex's
// 4,096-read limit (2026-12-21).
test("the triggers page's list stays under the read limit on a long history", async () => {
  const N = 5000;
  // Each finished trigger names three conversations: its creator, its home and its last run.
  const conversations = Array.from({ length: N }, (_, n) => [
    { _id: `run${n}`, user_id: USER, session_id: `s${n}`, title: `Run ${n}` },
    { _id: `home${n}`, user_id: USER, session_id: `h${n}`, title: `Home ${n}` },
    { _id: `by${n}`, user_id: USER, session_id: `b${n}`, title: `Creator ${n}` },
  ]).flat();
  // The one armed trigger is the oldest row, and its last run is a raw session uuid.
  const tasks = Array.from({ length: N }, (_, n) => n === 0
    ? { ...row(0, "scheduled"), last_run_session_uuid: "s0" }
    : { ...row(n, "completed"), last_run_conversation_id: `run${n}`, originating_conversation_id: `home${n}`, created_by_conversation_id: `by${n}` });
  const db = makeFakeDb({ agent_tasks: tasks, conversations }, { indexes: schemaIndexes(schema) });
  let reads = 0;
  const ctx = {
    auth: { getUserIdentity: async () => ({ subject: `${USER}|session` }) },
    db: {
      get: (id: any) => { reads++; return db.get(id); },
      query: (table: any) => { reads++; return db.query(table); },
    },
  };
  const out: any[] = await (webList as any)._handler(ctx, {});

  expect(reads).toBeGreaterThanOrEqual(RUN_CONVERSATION_READS);
  expect(reads).toBeLessThan(4096);
  expect(out).toHaveLength(1 + FINISHED_HISTORY_CAP);
  const byId = new Map(out.map((t) => [t._id, t]));
  expect(byId.get("t0")).toMatchObject({ last_run_conversation_id: "run0", last_run_conversation_title: "Run 0" });
  expect(byId.get(`t${N - 1}`)).toMatchObject({ last_run_conversation_title: `Run ${N - 1}`, originating_conversation_title: `Home ${N - 1}` });
  // Past the lookups a row keeps its link and goes without the title.
  const oldest = byId.get(`t${N - FINISHED_HISTORY_CAP}`);
  expect(oldest.last_run_conversation_id).toBe(`run${N - FINISHED_HISTORY_CAP}`);
  expect(oldest.last_run_conversation_title).toBeUndefined();
});
