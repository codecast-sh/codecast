// A stopped change is owed by its own record, chg-N, with a task or without one, and two changes on one task are told
// apart (docs/architecture/changes.md CH11). What a run with only a task does is owedChanges.test.ts. Synthetic data.
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { REPO, makeWorld } from "./codeChanges.testkit";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const SHIPS = 'digraph change {\n  graph [label="Change", kind="line", takes="change,branch"]\n}';
const NODES = [["start", "start"], ["check", "command"], ["exit", "exit"]].map(([id, type]) => ({ id, label: id === "check" ? "Check" : id, shape: "box", type }));

async function world() {
  const w = await makeWorld({ minting: true });
  const flow = await w.run((db) => db.insert("workflows", { user_id: w.ann, team_id: w.team, name: "change", slug: "change", label: "Change", source: SHIPS, nodes: NODES, edges: [{ from: "start", to: "check" }, { from: "check", to: "exit" }], created_at: 1, updated_at: 1 }));
  const session = await w.session(w.ann, { updated_at: Date.now() });
  const change = async (branch: string, more: Record<string, unknown> = {}) => (await w.t.mutation(api.codeChanges.resolveFromCli, { api_token: w.tokenOf(w.ann), repository: REPO, source: "branch", branch, conversation_id: session, ...more } as any) as any).change_id;
  const start = (more: Record<string, unknown>) => w.flowRun(w.ann, { workflow_id: flow, workflow_name: "change", current_node_id: "check", spawner_conversation_id: session, created_at: Date.now(), ...more });
  const settle = async () => { for (let i = 0; i < 4; i++) { await new Promise((done) => setTimeout(done, 10)); await w.t.finishInProgressScheduledFunctions(); } };
  const fail = async (run: any) => {
    await w.run((db) => db.patch(run, { status: "failed", fail_reason: "tests failed", updated_at: Date.now() }));
    await w.t.mutation(internal.owedChanges.note, { run_id: run });
    await settle();
  };
  const look = (run: any) => w.t.mutation(internal.owedChanges.look, { run_id: run }) as Promise<string>;
  const lookAfter = async (run: any, ms: number) => {
    await w.run(async (db) => { const r = await db.get(run); await db.patch(run, { owed: { ...r.owed, since: r.owed.since - ms, stopped_at: r.owed.stopped_at - ms, ...(r.owed.asked_at ? { asked_at: r.owed.asked_at - ms } : {}) } }); });
    return look(run);
  };
  const all = (table: string) => w.run((db) => db.query(table).collect()) as Promise<any[]>;
  const goes = (id: any) => w.run((db) => db.patch(id, { inbox_killed_at: Date.now(), active_task_id: undefined }));
  return { ...w, flow, session, other: w.session, newTask: w.task, change, start, fail, look, lookAfter, all, goes };
}
/** Whether a record is still looked at. */
const owes = (run: any): boolean => !!run.owed && !!run.owed_look_at;

describe("a change with no task", () => {
  test("is owed when its run stops, and its session is told once, by its number", async () => {
    const w = await world();
    const chg = await w.change("one");
    const run = await w.start({ change_id: chg });
    await w.fail(run);
    expect(owes(await w.row(run))).toBe(true);
    expect(await w.lookAfter(run, 16 * MINUTE)).toBe("asked");
    await w.look(run);
    const said = (await w.all("pending_messages")).map((m) => String(m.content));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("cast workflow show chg-1");
    expect(said[0]).toMatch(/stays owed until it is live[\s\S]*cast change link chg-1 --task[\s\S]*cast change drop chg-1/);
    expect(said[0]).not.toContain("ct-");
  });

  test("is told to the session that wrote it when the one that started its run is gone", async () => {
    const w = await world();
    const chg = await w.change("one");
    const starter = await w.other(w.ann);
    const run = await w.start({ change_id: chg, spawner_conversation_id: starter });
    await w.goes(starter);
    await w.fail(run);
    expect(await w.lookAfter(run, 16 * MINUTE)).toBe("asked");
    expect((await w.all("pending_messages")).map((m) => m.conversation_id)).toEqual([w.session]);
  });

  test("goes to a new session when its own is gone, once, and then to the person", async () => {
    const w = await world();
    const chg = await w.change("one", { title: "Faster search" });
    const run = await w.start({ change_id: chg });
    await w.goes(w.session);
    await w.fail(run);
    expect((await w.row(run)).owed).toMatchObject({ step: "takeover", took_over: true });
    const taken = (await w.row(run)).owed.asked;
    expect(await w.row(taken)).toMatchObject({ user_id: w.ann, title: "Faster search", project_path: "/work/app" });
    const [brief] = (await w.all("pending_messages")).filter((m) => m.conversation_id === taken);
    expect(String(brief.content)).toMatch(/^Take over shipping chg-1\.[\s\S]*cast change show chg-1[\s\S]*cast flow run --change chg-1/);
    // The task it was started on only carries the change, which still has none.
    expect((await w.all("tasks")).map((t) => t.carrier_of)).toEqual([chg]);
    expect((await w.row(chg)).task_id).toBeUndefined();
    expect((await w.all("change_notes")).map((n) => n.text)).toEqual(["Its session is gone, so a new session takes the change over."]);

    // Its page says who has it, to a teammate too; a session that is not theirs to read stays unnamed.
    const owed = async (who: string) => ((await w.as(who).query(api.codeChanges.get, { ref: "chg-1" })) as any).runs[0].owed;
    expect(await owed(w.ann)).toMatchObject({ why: "A new session has it", session: { conversation_id: taken, title: "Faster search" } });
    expect((await owed(w.bob)).why).toBe("A new session has it");

    await w.goes(taken);
    expect(await w.lookAfter(run, 3 * HOUR)).toBe("takeover");
    const [bell] = (await w.all("notifications")).filter((n) => n.type === "task_failed");
    expect(bell).toMatchObject({ recipient_user_id: w.ann, entity_type: "change", entity_id: "chg-1", link: "/changes/chg-1" });
    expect(bell.message).toStartWith("Not live, and yours to decide: Faster search (chg-1).");
  });

  test("is taken over in its own repository when nobody's folder says where", async () => {
    const w = await world();
    const chg = await w.change("one");
    const device = (device_id: string, last_seen: number, root: string, origin: string) => w.run((db) => db.insert("devices", { user_id: w.ann, device_id, label: device_id, platform: "linux", last_seen, git_plane: [{ root, origin, origin_ok: true }] } as any));
    await device("old", 1, "/old/app", `git@github.com:${REPO}.git`);
    await device("new", 2, "/new/app", `https://github.com/${REPO}`);
    await device("else", 3, "/new/other", "https://github.com/acme/other");
    // It was written by a teammate's session, whose folders are on their machine.
    const theirs = await w.other(w.bob, { project_path: "/bob/app", inbox_killed_at: 1 });
    await w.run((db) => db.patch(chg, { writer_conversation_id: theirs, asked_by_conversation_id: undefined }));
    const run = await w.start({ change_id: chg });
    await w.goes(w.session);
    await w.fail(run);
    const taken = (await w.row(run)).owed.asked;
    expect(await w.row(taken)).toMatchObject({ user_id: w.ann, project_path: "/new/app", git_remote_url: `https://github.com/${REPO}` });
  });

  test("is owed no more once it landed or a person dropped it", async () => {
    for (const over of [{ landed_at: Date.now(), landed_sha: "a".repeat(40) }, { closed_at: Date.now() }]) {
      const w = await world();
      const chg = await w.change("one");
      const run = await w.start({ change_id: chg });
      await w.fail(run);
      await w.run((db) => db.patch(chg, over));
      expect(await w.look(run)).toBe("settled");
      expect(owes(await w.row(run))).toBe(false);
    }
  });

  test("whose look keeps failing is told to the person by its number", async () => {
    const w = await world();
    const run = await w.start({ change_id: await w.change("one", { title: "Faster search" }) });
    await w.fail(run);
    // A stop at a time no date can hold: telling its session of it throws.
    await w.run(async (db) => { const r = await db.get(run); await db.patch(run, { owed: { ...r.owed, stopped_at: -1e17 } }); });
    const bells = async () => (await w.all("notifications")).filter((n) => n.type === "task_failed");
    expect(await w.look(run)).toBe("look_failed");
    expect(await bells()).toHaveLength(0);
    for (let i = 0; i < 2; i++) await w.look(run);
    const [bell, ...more] = await bells();
    expect(more).toEqual([]);
    expect(bell).toMatchObject({ entity_type: "change", entity_id: "chg-1" });
    expect(bell.message).toStartWith("Not live, and yours to decide: Faster search (chg-1). Codecast could not look at it");
  });

  test("hands its record to its next run", async () => {
    const w = await world();
    const chg = await w.change("one");
    const first = await w.start({ change_id: chg });
    await w.fail(first);
    await w.lookAfter(first, 5 * HOUR);
    const { since } = (await w.row(first)).owed;
    const next = await w.start({ change_id: chg });
    await w.fail(next);
    expect((await w.row(first)).owed).toBeUndefined();
    expect((await w.row(next)).owed.since).toBe(since);
  });
});

describe("two changes on one task", () => {
  const two = async () => {
    const w = await world();
    const task = await w.task(w.ann, { status: "in_progress" });
    const more = { task_id: await w.ref(task), task_named: true };
    const [a, b] = [await w.change("one", more), await w.change("two", more)];
    return { ...w, task, a, b };
  };

  test("each keep their own record, and neither's run speaks for the other", async () => {
    const w = await two();
    const first = await w.start({ change_id: w.a, task_id: w.task });
    await w.fail(first);
    // The other one's run is live, then stops, then another goes through: the first is owed all the while.
    const second = await w.start({ change_id: w.b, task_id: w.task });
    expect(await w.look(first)).not.toBe("settled");
    await w.fail(second);
    for (const run of [first, second]) expect(owes(await w.row(run))).toBe(true);
    await w.start({ change_id: w.b, task_id: w.task, status: "completed" });
    expect(await w.look(first)).not.toBe("settled");
    expect(await w.look(second)).toBe("settled");
  });

  test("a stop is told though the other's run is newer", async () => {
    const w = await two();
    const first = await w.start({ change_id: w.a, task_id: w.task });
    await w.start({ change_id: w.b, task_id: w.task, created_at: Date.now() + 1 });
    await w.run((db) => db.patch(first, { status: "failed", fail_reason: "tests failed" }));
    expect(await w.t.mutation(internal.runStopTell.tellFailed, { run: first, at: Date.now() })).toBe(true);
    const [said] = await w.all("pending_messages");
    expect(String(said.content)).toContain(`cast task dep ${await w.ref(w.task)} --blocked-by`);
    expect(String(said.content)).toContain(`cast workflow show ${await w.ref(w.a)}`);
  });

  test("one giving up leaves the other's record", async () => {
    const w = await two();
    const [first, second] = [await w.start({ change_id: w.a, task_id: w.task }), await w.start({ change_id: w.b, task_id: w.task })];
    await w.fail(first);
    await w.run((db) => db.patch(second, { cancel_then: "person" }));
    await w.fail(second);
    expect(owes(await w.row(first))).toBe(true);
    expect((await w.row(second)).owed).toBeUndefined();
  });

  test("the task closed as done leaves a change off main owed; dropped, it gives it up", async () => {
    const w = await two();
    const run = await w.start({ change_id: w.a, task_id: w.task });
    await w.fail(run);
    await w.run((db) => db.patch(w.task, { status: "done" }));
    expect(await w.look(run)).not.toBe("settled");
    await w.run((db) => db.patch(w.task, { status: "dropped" }));
    expect(await w.look(run)).toBe("settled");
  });

  test("what the task waits for holds its change, whichever task the change is for now", async () => {
    const w = await two();
    const run = await w.start({ change_id: w.a, task_id: w.task });
    await w.fail(run);
    const [other, waits] = [await w.newTask(w.ann), await w.newTask(w.ann)];
    await w.run(async (db) => { await db.patch(other, { blocked_by: [(await db.get(waits)).short_id] }); await db.patch(w.a, { task_id: other }); });
    expect(await w.look(run)).toBe("blocked");
  });
});

test("a record from before its change had a number goes on with the change's first run", async () => {
  const w = await world();
  const task = await w.task(w.ann, { status: "in_progress" });
  const before = await w.start({ task_id: task });
  await w.fail(before);
  await w.lookAfter(before, 5 * HOUR);
  const { since } = (await w.row(before)).owed;
  const run = await w.start({ change_id: await w.change("one", { task_id: await w.ref(task), task_named: true }), task_id: task });
  expect(await w.look(before)).toBe("settled");
  await w.fail(run);
  expect((await w.row(before)).owed).toBeUndefined();
  expect((await w.row(run)).owed.since).toBe(since);
});
