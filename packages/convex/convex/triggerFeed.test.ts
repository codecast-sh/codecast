// The web app's changes feed: only what was touched past the cursor, and word
// of triggers that left the account.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { makeFakeDb, schemaIndexes } from "./testDb";
import schema from "./schema";
import { deleteTaskRow, patchTask } from "./lib/agentTaskRows";
import { webListChanged } from "./triggerFeed";

const row = (n: number, extra: Record<string, any> = {}) => ({ _id: `t${n}`, _creationTime: n, user_id: "user_1", status: "scheduled", retry_count: 0, prompt: "check", ...extra });
const world = (rows: any[]) => makeFakeDb({ agent_tasks: rows, agent_task_departures: [], conversations: [] }, { indexes: schemaIndexes(schema) });
const ask = (db: any, since: number, user: string | null = "user_1") =>
  (webListChanged as any)._handler({ db, auth: { getUserIdentity: async () => (user ? { subject: `${user}|session` } : null) } }, { since });
const ids = (answer: any) => answer.rows.map((r: any) => r._id).sort();

test("sends the rows touched past the cursor, whatever their status, and nobody else's", async () => {
  const db = world([row(1), row(2, { touched_at: 100 }), row(3, { touched_at: 200, status: "completed" }), row(4, { touched_at: 300 }), row(5, { touched_at: 300, user_id: "user_2" })]);
  expect(ids(await ask(db, 100))).toEqual(["t3", "t4"]);
});

test("a trigger that changes joins the answer", async () => {
  const db = world([row(1), row(2)]);
  const before = Date.now();
  expect(ids(await ask(db, before - 1))).toEqual([]);
  await patchTask({ db }, await db.get("t1"), { status: "paused" });
  const answer = await ask(db, before - 1);
  expect(ids(answer)).toEqual(["t1"]);
  expect(answer.rows[0].status).toBe("paused");
});

test("a deleted trigger is named as departed to its owner alone", async () => {
  const db = world([row(1), row(2)]);
  const before = Date.now();
  await deleteTaskRow({ db }, await db.get("t1"));
  expect((await ask(db, before - 1)).departed).toEqual([{ id: "t1", at: expect.any(Number) }]);
  expect((await ask(db, before - 1, "user_2")).departed).toEqual([]);
});

test("a deletion clears the account's departures older than a month", async () => {
  const db = world([row(1)]);
  const old = Date.now() - 31 * 24 * 3_600_000;
  await db.insert("agent_task_departures", { user_id: "user_1", task_id: "t8", departed_at: old });
  await db.insert("agent_task_departures", { user_id: "user_2", task_id: "t9", departed_at: old });
  await deleteTaskRow({ db }, await db.get("t1"));
  expect((await ask(db, 0)).departed.map((d: any) => d.id)).toEqual(["t1"]);
  expect((await ask(db, 0, "user_2")).departed.map((d: any) => d.id)).toEqual(["t9"]);
});

test("a trigger handed to another account departs from the first and arrives at the second", async () => {
  const db = world([row(1)]);
  const before = Date.now();
  await patchTask({ db }, await db.get("t1"), { user_id: "user_2" });
  const first = await ask(db, before - 1);
  expect([ids(first), first.departed.map((d: any) => d.id)]).toEqual([[], ["t1"]]);
  expect(ids(await ask(db, before - 1, "user_2"))).toEqual(["t1"]);
});

test("a caller with no identity is refused, never told the list is empty", async () => {
  expect(await ask(world([row(1, { touched_at: 5 })]), 0, null)).toBeNull();
});

// A write that skips the stamp is invisible to every open window.
test("each raw write to a trigger stamps touched_at, or changes nothing a window shows", () => {
  const unseen = [/lease_expires_at/, /hosted_home: stamp/];
  // The files that patch a trigger's row themselves, and the names they hold it by.
  const rows: Record<string, RegExp> = { agentTasks: /^(task\._id|t\._id|args\.task_id)/, orgRoles: /^routine\._id/, orgAgenda: /^found\._id/ };
  const writes = Object.entries(rows).flatMap(([file, held]) => {
    const own = readFileSync(`${import.meta.dir}/${file}.ts`, "utf8").split("ctx.db.patch(").slice(1).map((s) => s.slice(0, 520).split("});")[0]!).filter((s) => held.test(s));
    expect(own.length, `${file}.ts patches no trigger by these names any more`).toBeGreaterThan(0);
    return own;
  });
  expect(writes.length).toBeGreaterThan(4);
  expect(writes.filter((w) => !w.includes("touched_at") && !unseen.some((u) => u.test(w)))).toEqual([]);
});
