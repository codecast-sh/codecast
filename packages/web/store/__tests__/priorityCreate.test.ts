// New priority (store createPriority, convex priorities.create): the row
// paints at once, last in the person's order, holding the task it was made
// from, which leaves the priority it was on; a list push from before the
// server had it keeps it; the server's row, carrying the same client key,
// supersedes it with no duplicate; a refused create takes it away again.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { makeAppDispatch } from "../../lib/hostedKick";
import { localPriorityId, withLiveRanks } from "../../lib/priorities";
import { priorityWrites } from "../../lib/priorityWrites";

const ME = "u_me";
const WS = "team:t1";
const owner = {};
const st = () => useInboxStore.getState() as any;
const tick = () => new Promise((r) => setTimeout(r, 0));

const task = { kind: "task", id: "t7", short_id: "ct-7", title: "Ship the board", status: "open", priority: "medium", critical: false, state: "idle", last_active_at: 1, created_at: 1 };
const row = (n: number, over: Record<string, unknown> = {}) => ({
  _id: `p${n}`, short_id: `pri-${n}`, title: `P${n}`, status: "active", person_pos: null, ai_rank: n, last_active_at: 1, rank: n,
  user_id: ME, workspace: WS, mine: true, counts: { critical_done: 0, critical_total: 0 }, sessions: [], items: [], ...over,
});
const SERVER = [row(1, { items: [task] }), row(2)];
const push = (rows: unknown[]) => st().syncTable("priorities", rows);
const rows = () => Object.values(st().priorities) as any[];

let calls: Array<{ action: string; args: any; resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
const answer = async (i: number, ok = true) => {
  if (ok) calls[i].resolve(null); else calls[i].reject(new Error("Uncaught Error: you are not a member of that workspace"));
  for (let n = 0; n < 5; n++) await tick();
};

beforeEach(() => {
  calls = [];
  useInboxStore.setState({ currentUser: { _id: ME, name: "Me" } as any, pending: {}, priorities: {}, priorityDetails: {}, tasks: {} } as any);
  st()._setDispatch(makeAppDispatch((a) => new Promise((resolve, reject) => { calls.push({ action: a.action, args: a.args, resolve, reject }); }), async () => {}), { owner });
  push(SERVER);
});
afterEach(() => st()._clearDispatch(owner));

test("a priority made from a task paints at once, last, holding the task, and the server's row supersedes it", async () => {
  priorityWrites(() => {}).create({ workspace: WS, title: "Ship the board", task: "ct-7", from: "pri-1" });
  const stub = rows().find((r) => r._id.startsWith("local-priority-"));
  expect(stub).toMatchObject({ title: "Ship the board", mine: true, workspace: WS, owner: "Me", status: "active" });
  expect(stub.items.map((i: any) => i.short_id)).toEqual(["ct-7"]);
  expect(st().priorities.p1.items).toEqual([]);
  expect(withLiveRanks(rows()).find((r) => r._id === stub._id)?.rank).toBe(3);
  const [clientKey, init] = calls[0].args;
  expect(calls[0].action).toBe("createPriority");
  expect(stub._id).toBe(localPriorityId(clientKey));
  expect(init).toMatchObject({ workspace: WS, title: "Ship the board", task: "ct-7" });

  // A list push from before the server had it keeps the painted row.
  await tick();
  push(SERVER);
  expect(rows().some((r) => r._id === stub._id)).toBe(true);
  expect(st().priorities.p1.items).toEqual([]);

  // The server's row carries the key: it takes the painted row's place, once.
  push([row(1), row(2), row(9, { title: "Ship the board", client_key: clientKey, items: [{ ...task, by: "person" }], ai_rank: 3 })]);
  await answer(0);
  expect(rows().map((r) => r._id).sort()).toEqual(["p1", "p2", "p9"]);
  expect(st().priorities.p9.items.map((i: any) => i.short_id)).toEqual(["ct-7"]);
});

test("a refused create takes its row away and puts the task back", async () => {
  const errors: string[] = [];
  priorityWrites((m) => errors.push(m)).create({ workspace: WS, title: "Ship the board", task: "ct-7", from: "pri-1" });
  expect(rows()).toHaveLength(3);
  await answer(0, false);
  expect(rows().map((r) => r._id).sort()).toEqual(["p1", "p2"]);
  expect(st().priorities.p1.items.map((i: any) => i.short_id)).toEqual(["ct-7"]);
  expect(errors).toHaveLength(1);
});
