import { afterEach, describe, expect, test } from "bun:test";
import { finishBackends } from "./originator.testkit";
import { drain, world } from "./noMemory.world.testkit";
import { NO_MEMORY_CALLER_REFUSAL, NO_MEMORY_TARGET_REFUSAL } from "./lib/noMemory";

afterEach(finishBackends);

// An agent can report any session as a station of a run it made. That is no start of the session, so
// it opens nothing in either direction, and the run's flag goes only to a session born in the run.

type World = Awaited<ReturnType<typeof world>>;
const startRun = async (w: World, by: string) => (await w.call("/cli/workflow-runs/create", { workflow_name: "x", spawner_session: by, project_path: "/repo" }, by)).body.run_id as string;
const report = async (w: World, run_id: string, node: string, session_id: string, by: string) => {
  const out = await w.call("/cli/workflow-runs/progress", { run_id, current_node_id: node, node_id: node, node_status: "running", session_id }, by);
  expect(out.status).toBe(200);
  await drain(w);
};
/** `by` starts a run, reports itself as its first session and `target` as a station. */
const claim = async (w: World, by: string, target: string, run?: string) => {
  const run_id = run ?? (await startRun(w, by));
  await report(w, run_id, "a", by, by);
  await report(w, run_id, "b", target, by);
  return run_id;
};
const read = (w: World, target: string, by: string) => w.call("/cli/read", { conversation_id: target }, by);
const row = (w: World, id: unknown) => w.t.run((ctx: any) => ctx.db.get(id)) as Promise<any>;

describe("a session reported as a station of a run", () => {
  test("an ordinary agent does not open a session without memory by it", async () => {
    const w = await world();
    const run_id = await claim(w, "sess-other", "sess-quiet");
    expect(await row(w, w.quiet)).toMatchObject({ workflow_run_id: run_id, is_workflow_sub: true, no_memory: true });
    const out = await read(w, "sess-quiet", "sess-other");
    expect([out.status, out.body.error]).toEqual([403, NO_MEMORY_TARGET_REFUSAL]);
  });

  test("nor one that was started after the run", async () => {
    const w = await world();
    const run_id = await startRun(w, "sess-other");
    await w.conv({ no_memory: true, title: "Later quiet", session_id: "sess-later" });
    await claim(w, "sess-other", "sess-later", run_id);
    expect((await read(w, "sess-later", "sess-other")).body.error).toBe(NO_MEMORY_TARGET_REFUSAL);
  });

  test("a session without memory does not open an ordinary one by it, and does not close it to others", async () => {
    const w = await world();
    const run_id = await claim(w, "sess-quiet", "sess-other");
    // It works in the run and keeps its own memory: it was there before the run.
    expect(await row(w, w.other)).toMatchObject({ workflow_run_id: run_id, is_workflow_sub: true });
    expect(await w.flag(w.other)).toBe(false);
    expect((await read(w, "sess-other", "sess-quiet")).body.error).toBe(NO_MEMORY_CALLER_REFUSAL);
    await w.conv({ title: "Third", session_id: "sess-third" });
    expect((await read(w, "sess-other", "sess-third")).status).toBe(200);
    expect((await w.call("/cli/search", { query: "anything" }, "sess-other")).status).toBe(200);
  });

  test("nor an ordinary one that was started after the run", async () => {
    const w = await world();
    const run_id = await startRun(w, "sess-quiet");
    await w.conv({ title: "Later", session_id: "sess-later" });
    await claim(w, "sess-quiet", "sess-later", run_id);
    expect((await read(w, "sess-later", "sess-quiet")).body.error).toBe(NO_MEMORY_CALLER_REFUSAL);
  });

  test("a session without memory does not reach another one's tree by reporting itself to a run of it", async () => {
    const w = await world();
    await w.conv({ no_memory: true, title: "Second quiet", session_id: "sess-quiet2" });
    const run_id = await startRun(w, "sess-quiet2");
    await report(w, run_id, "a", "sess-quiet2", "sess-quiet2");
    await report(w, run_id, "b", "sess-quiet", "sess-quiet");
    expect((await read(w, "sess-quiet2", "sess-quiet")).body.error).toBe(NO_MEMORY_CALLER_REFUSAL);
  });

  test("the log of a run without memory stays closed when it is reported to another run", async () => {
    const w = await world();
    const quietRun = await startRun(w, "sess-quiet");
    const log = (await row(w, quietRun)).primary_conversation_id;
    const session = (await row(w, log)).session_id;
    // Its first session, so the log is stamped with the ordinary agent's run and is not made a station.
    await report(w, await startRun(w, "sess-other"), "a", session, "sess-other");
    expect((await read(w, String(log), "sess-other")).body.error).toBe(NO_MEMORY_TARGET_REFUSAL);
  });

  test("another person's session is not touched", async () => {
    const w = await world();
    const theirs = await w.t.run(async (ctx: any) => {
      const cy = await ctx.db.insert("users", { email: "cy@example.com" });
      return ctx.db.insert("conversations", { user_id: cy, agent_type: "claude_code", session_id: "sess-cy", started_at: 1, updated_at: 1, message_count: 0, status: "active" });
    });
    await claim(w, "sess-quiet", "sess-cy");
    const after = await row(w, theirs);
    expect([after.workflow_run_id, after.is_workflow_sub, after.no_memory]).toEqual([undefined, undefined, undefined]);
  });
});

describe("a station the run started", () => {
  test("without a parent it takes the run's flag, is closed to others and reads nothing but its own tree", async () => {
    const w = await world();
    const run_id = await startRun(w, "sess-quiet");
    await report(w, run_id, "a", "sess-quiet", "sess-quiet");
    const station = await w.conv({ title: "Headless", session_id: "sess-headless" });
    await report(w, run_id, "b", "sess-headless", "sess-quiet");
    expect(await w.flag(station)).toBe(true);
    expect((await read(w, "sess-headless", "sess-other")).body.error).toBe(NO_MEMORY_TARGET_REFUSAL);
    expect((await read(w, "sess-other", "sess-headless")).body.error).toBe(NO_MEMORY_CALLER_REFUSAL);
    expect((await read(w, "sess-headless", "sess-headless")).status).toBe(200);
  });

  test("it counts as running without memory when its run gets the flag after it joined", async () => {
    const w = await world();
    const run_id = await startRun(w, "sess-other");
    await report(w, run_id, "a", "sess-other", "sess-other");
    const station = await w.conv({ title: "Headless", session_id: "sess-headless" });
    await report(w, run_id, "b", "sess-headless", "sess-other");
    await w.t.run((ctx: any) => ctx.db.patch(w.other, { no_memory: true }));
    expect(await w.flag(station)).toBe(false);
    expect((await w.call("/cli/search", { query: "anything" }, "sess-headless")).status).toBe(403);
    await w.conv({ title: "Third", session_id: "sess-third" });
    expect((await read(w, "sess-headless", "sess-third")).body.error).toBe(NO_MEMORY_TARGET_REFUSAL);
  });
});
