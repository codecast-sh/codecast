// The trigger feed reads the roster once, then follows what was touched since.
import { afterEach, beforeEach, expect, it } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { applyTriggerChanges, askForRoster, cursorAfter } from "../useSyncTriggers";

const MIN = 60_000;
const T = 1_798_686_000_000; // a round ten minutes
const id = (n: number) => `rx7${String(n).padStart(29, "0")}`;
const row = (n: number, status = "scheduled", touched_at?: number) => ({ _id: id(n), user_id: "u1", status, title: `t${n}`, created_at: n, ...(touched_at ? { touched_at } : {}) });
const tasks = () => (useInboxStore.getState() as any).agentTasks;
const flush = (ms = 0) => new Promise((r) => setTimeout(r, ms));
function fakeConvex(answers: Record<string, any> = {}) {
  const asked: string[] = [];
  return { asked, client: { query: async (_fn: any, a: { id: string }) => { asked.push(a.id); return answers[a.id] ?? null; } } as any };
}

// Each test is another account's window: the epoch moves, so the cursor starts over.
const leaves: Array<() => void> = [];
afterEach(() => { for (const leave of leaves.splice(0)) leave(); });
beforeEach(() => useInboxStore.setState((s: any) => ({ agentTasks: {}, pending: {}, syncLogFloorEpoch: s.syncLogFloorEpoch + 1 })));

it("rounds the cursor down to a minute, two minutes behind the newest touch", () => {
  expect(cursorAfter([row(1)])).toBe(0);
  expect(cursorAfter([row(1, "scheduled", T + 3 * MIN), row(2, "scheduled", T - MIN)])).toBe(T + MIN);
  expect(cursorAfter([row(1, "scheduled", T + 3 * MIN - 1)])).toBe(T);
});

it("reads the roster once however many surfaces ask, and checks the armed rows it lacks", async () => {
  useInboxStore.getState().syncTable("agentTasks", [row(1), row(2), row(3, "completed")], { isDelta: true });
  let reads = 0;
  const read = { query: async () => { reads++; return [row(1, "scheduled", T)]; } };
  const { client, asked } = fakeConvex();
  const ask = () => leaves.push(askForRoster({ read, convex: client, current: () => true }));
  for (let i = 0; i < 3; i++) ask();
  await flush();
  ask();
  await flush();
  expect(reads).toBe(1);
  expect(asked).toEqual([id(2)]);
  expect(Object.keys(tasks()).sort()).toEqual([id(1), id(3)]);
});

it("files nothing read while the sign-in was lost, and tries again", async () => {
  useInboxStore.getState().syncTable("agentTasks", [row(1)], { isDelta: true });
  const { client, asked } = fakeConvex();
  let signedIn = false;
  const read = { query: async () => (signedIn ? [row(1), row(2)] : []) };
  leaves.push(askForRoster({ read, convex: client, current: () => signedIn }, 5));
  await flush();
  expect([Object.keys(tasks()), asked]).toEqual([[id(1)], []]);
  signedIn = true;
  await flush(30);
  expect(Object.keys(tasks()).sort()).toEqual([id(1), id(2)]);
});

it("a retry goes on for a surface still mounted when the first one left with its sign-in lost", async () => {
  const { client } = fakeConvex();
  const read = { query: async () => [row(1)] };
  const leave = askForRoster({ read, convex: client, current: () => false }, 5);
  await flush();
  leave();
  leaves.push(askForRoster({ read, convex: client, current: () => true }, 5));
  await flush(30);
  expect(Object.keys(tasks())).toEqual([id(1)]);
});

it("a departed trigger is checked by id once, and dropped only when the server has none", async () => {
  useInboxStore.getState().syncTable("agentTasks", [row(1), row(2), row(3)], { isDelta: true });
  const { client, asked } = fakeConvex({ [id(2)]: { ...row(2), user_id: "u2" } });
  const answer = { rows: [row(3, "running", T)], departed: [{ id: id(1), at: T }, { id: id(2), at: T }, { id: id(3), at: T }, { id: id(9), at: T }] };
  expect(applyTriggerChanges(client, answer)).toEqual(answer.rows);
  await flush();
  applyTriggerChanges(client, answer);
  await flush();
  expect(asked).toEqual([id(1), id(2)]);
  expect(tasks()[id(1)]).toBeUndefined();
  expect(tasks()[id(2)].user_id).toBe("u2");
  expect(tasks()[id(3)]).toBeDefined();
});

it("an answer the server refused changes nothing", () => {
  expect(applyTriggerChanges(fakeConvex().client, null)).toBeNull();
});
