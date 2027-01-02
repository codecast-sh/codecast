import { beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { FINISHED_HISTORY_CAP } from "@codecast/shared/contracts";
import { isHistoryCut, readTriggerHistory, triggerSig, verifyMissingArmed } from "../useSyncTriggers";

// The app-wide trigger feed asks for armed triggers and a recent tail of
// finished ones, so a run no longer re-sends the whole history. An armed row
// the answer stops carrying is checked by id: it may have finished outside
// the tail (kept, now finished) or be gone (dropped). Nothing else is touched.
const id = (n: number) => `rx7${String(n).padStart(29, "0")}`;
const row = (n: number, status: string) => ({ _id: id(n), user_id: "u1", status, title: `t${n}`, created_at: n });

function fakeConvex(answers: Record<string, any>) {
  const asked: string[] = [];
  return { asked, client: { query: async (_fn: any, args: { id: string }) => { asked.push(args.id); return answers[args.id] ?? null; } } as any };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("trigger feed keeps history", () => {
  beforeEach(() => {
    useInboxStore.setState({ agentTasks: {} } as any);
    useInboxStore.getState().syncTable("agentTasks", [row(1, "scheduled"), row(2, "scheduled"), row(3, "scheduled"), row(4, "completed")], { isDelta: true });
  });

  it("an armed row that finished outside the tail is kept, finished", async () => {
    const { client, asked } = fakeConvex({ [id(2)]: row(2, "completed") });
    verifyMissingArmed(client, [row(1, "scheduled"), row(3, "scheduled")]);
    await flush();
    const tasks = (useInboxStore.getState() as any).agentTasks;
    expect(asked).toEqual([id(2)]);
    expect(tasks[id(2)].status).toBe("completed");
    expect(tasks[id(4)].status).toBe("completed");
  });

  it("an armed row the server no longer has leaves the store; history stays", async () => {
    const { client } = fakeConvex({});
    verifyMissingArmed(client, [row(1, "scheduled"), row(2, "scheduled")]);
    await flush();
    const tasks = (useInboxStore.getState() as any).agentTasks;
    expect(tasks[id(3)]).toBeUndefined();
    expect(tasks[id(4)]).toBeDefined();
  });

  it("asks nothing when every armed row is in the answer", async () => {
    const { client, asked } = fakeConvex({});
    verifyMissingArmed(client, [row(1, "scheduled"), row(2, "scheduled"), row(3, "scheduled")]);
    await flush();
    expect(asked).toEqual([]);
  });
});

// The triggers page reads the history once, and the server cuts it at the newest
// FINISHED_HISTORY_CAP by creation. A trigger older than the cut leaves the
// answer the moment it completes, fails or is cancelled, and must stay in the
// store: History lists the ones that completed or failed.
describe("the triggers page's history read", () => {
  const at = (n: number, status: string) => ({ ...row(n, status), _creationTime: n });
  const finished = (count: number) => Array.from({ length: count }, (_, i) => at(100 + i, "completed"));
  const read = async (rows: any, byId: Record<string, any> = {}, current = () => true) => {
    const { client, asked } = fakeConvex(byId);
    const applied = await readTriggerHistory({ query: async () => rows }, client, current);
    await flush();
    return { applied, asked };
  };
  const tasks = () => (useInboxStore.getState() as any).agentTasks;
  const hold = (rows: any[]) => useInboxStore.getState().syncTable("agentTasks", rows, { isDelta: true });
  beforeEach(() => useInboxStore.setState({ agentTasks: {}, pending: {} } as any));

  it("keeps an old trigger that failed past the cut", async () => {
    hold([at(1, "scheduled")]);
    await read(finished(FINISHED_HISTORY_CAP), { [id(1)]: at(1, "failed") });
    expect(tasks()[id(1)].status).toBe("failed");
  });

  it("drops a finished trigger deleted elsewhere inside the cut, and asks about nothing older", async () => {
    const full = finished(FINISHED_HISTORY_CAP + 1);
    hold([at(2, "completed"), ...full]);
    const deleted = full[50]!;
    const { asked } = await read(full.filter((r) => r !== deleted));
    expect(asked).toEqual([deleted._id]);
    expect(tasks()[deleted._id]).toBeUndefined();
    expect(tasks()[id(2)]).toBeDefined();
  });

  it("reads as cut with cancelled triggers among the newest, which History does not list", async () => {
    const mixed = finished(FINISHED_HISTORY_CAP).map((r, i) => (i % 10 === 0 ? { ...r, status: "cancelled" } : r));
    await read(mixed);
    expect(isHistoryCut(Object.values(tasks()))).toBe(true);
    // Armed triggers never count toward the cap.
    expect(isHistoryCut([at(1, "scheduled"), ...mixed.slice(1)])).toBe(false);
  });

  it("a row a whole history lacks leaves the store only once the server says it is gone", async () => {
    hold([at(1, "completed"), at(2, "completed")]);
    const { asked } = await read(finished(3), { [id(2)]: at(2, "completed") });
    expect(asked.sort()).toEqual([id(1), id(2)]);
    expect(tasks()[id(1)]).toBeUndefined();
    expect(Object.keys(tasks())).toHaveLength(4);
  });

  it("leaves an armed row as the feeder last sent it", async () => {
    hold([{ ...at(1, "scheduled"), run_count: 5 }]);
    const { asked } = await read([{ ...at(1, "running"), run_count: 4 }, ...finished(2)]);
    expect(tasks()[id(1)]).toMatchObject({ status: "scheduled", run_count: 5 });
    expect(asked).toEqual([]);
  });

  it("files nothing when the page was left, or the server did not answer with a list", async () => {
    hold([at(1, "completed")]);
    expect(await read(finished(3), {}, () => false)).toEqual({ applied: false, asked: [] });
    expect(await read(null)).toEqual({ applied: false, asked: [] });
    expect(Object.keys(tasks())).toEqual([id(1)]);
  });
});

it("refreshes watch labels when only the watch or its alert changes", () => {
  const trigger = row(1, "scheduled");
  const watching = { ...trigger, watch: true };
  const overdue = { ...watching, watch_alert_id: "notice" };
  expect(triggerSig(watching)).not.toBe(triggerSig(trigger));
  expect(triggerSig(overdue)).not.toBe(triggerSig(watching));
});
