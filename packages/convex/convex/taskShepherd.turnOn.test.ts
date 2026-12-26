// Turning the task shepherd on and off: who may, what it makes, what a teammate sees.
import { describe, expect, test } from "bun:test";
import { shepherdWorld, shepherdRow, taskShepherdApi, triggers } from "./taskShepherd.testkit";
import { api } from "./_generated/api";

describe("turning the shepherd on", () => {
  test("a person turns it on with their own session: one row, one trigger of its own type", async () => {
    const w = await shepherdWorld();
    const line = await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
    expect(line).toMatchObject({ enabled: true, mine: true, state: "idle", per_hour: 6 });
    const row = await shepherdRow(w);
    expect(row).toMatchObject({ enabled: true, user_id: w.ids.owner, conversation_id: w.ids.session });
    expect((await triggers(w)).length).toBe(1);
  });

  test("turning it on again for the same session changes nothing", async () => {
    const w = await shepherdWorld();
    const set = () => w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
    await set();
    const first = await shepherdRow(w);
    await set();
    expect(await shepherdRow(w)).toEqual(first);
    expect((await triggers(w)).length).toBe(1);
  });

  test("a session that is not the caller's is refused", async () => {
    const w = await shepherdWorld();
    await expect(w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.otherSession, enabled: true })).rejects.toThrow(/own session/);
    expect(await shepherdRow(w)).toBeNull();
  });

  test("a person who cannot open the task cannot shepherd it", async () => {
    const w = await shepherdWorld();
    const stranger = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ids.stranger, title: "Cy", status: "active", session_id: "cy", agent_type: "claude_code", created_at: 1, updated_at: 1 }));
    await expect(w.as(w.ids.stranger).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: stranger, enabled: true })).rejects.toThrow(/Task not found/);
  });

  test("a finished task has nothing to wait for", async () => {
    const w = await shepherdWorld();
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { status: "done" }));
    await expect(w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true })).rejects.toThrow(/reopen it first/);
  });

  test("an agent that is not signed in cannot", async () => {
    const w = await shepherdWorld();
    await expect(w.t.mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true })).rejects.toThrow(/Unauthorized/);
  });
});

describe("turning it off", () => {
  test("off stands the trigger down and keeps the row", async () => {
    const w = await shepherdWorld();
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
    const line = await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", enabled: false });
    expect(line).toMatchObject({ enabled: false, off_reason: "person" });
    expect((await triggers(w)).filter((r: any) => r.status !== "completed")).toEqual([]);
  });

  test("a teammate cannot turn off what somebody else turned on", async () => {
    const w = await shepherdWorld();
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
    await expect(w.as(w.ids.mate).mutation(taskShepherdApi.set, { task_id: "ct-1", enabled: false })).rejects.toThrow(/turned the shepherd on/);
    expect((await shepherdRow(w)).enabled).toBe(true);
  });

  test("one trigger serves a session that shepherds two tasks, and goes with the last", async () => {
    const w = await shepherdWorld();
    const second = await w.t.run((ctx: any) => ctx.db.insert("tasks", { user_id: w.ids.owner, team_id: w.ids.team, workspace: `team:${w.ids.team}`, short_id: "ct-2", title: "Other", status: "open", task_type: "task", priority: "medium", source: "human", created_at: 1, updated_at: 1 }));
    const on = (task: string) => w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: task, conversation_id: w.ids.session, enabled: true });
    await on("ct-1");
    await on("ct-2");
    expect((await triggers(w)).length).toBe(1);
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", enabled: false });
    expect((await triggers(w)).filter((r: any) => r.status !== "completed").length).toBe(1);
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: String(second), enabled: false });
    expect((await triggers(w)).filter((r: any) => r.status !== "completed").length).toBe(0);
  });
});

describe("what a teammate sees", () => {
  test("a teammate who can open the task but not the session learns that it is shepherded and nothing more", async () => {
    const w = await shepherdWorld();
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
    const seen = await w.as(w.ids.mate).query(taskShepherdApi.forTask, { task_id: "ct-1" });
    expect(seen).toEqual({ _id: String(w.ids.task), task_id: String(w.ids.task), enabled: true, mine: false });
  });

  test("the owner sees the session and the limit", async () => {
    const w = await shepherdWorld();
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
    const seen = await w.as(w.ids.owner).query(taskShepherdApi.forTask, { task_id: "ct-1" });
    expect(seen).toMatchObject({ mine: true, session: { id: String(w.ids.session), title: "Queue work" }, per_hour: 6 });
  });

  test("a stranger who cannot open the task sees nothing", async () => {
    const w = await shepherdWorld();
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
    expect(await w.as(w.ids.stranger).query(taskShepherdApi.forTask, { task_id: "ct-1" })).toBeNull();
  });
});

describe("the web store's write", () => {
  test("setTaskShepherd rides dispatch to the same rules: on for the person's session, refused for another's, off again", async () => {
    const w = await shepherdWorld();
    const dispatch = (args: unknown[]) => w.as(w.ids.owner).mutation((api as any).dispatch.dispatch, { action: "setTaskShepherd", args });
    await dispatch(["ct-1", w.ids.session, true]);
    expect(await shepherdRow(w)).toMatchObject({ enabled: true, conversation_id: w.ids.session });
    await dispatch(["ct-1", null, false]);
    expect(await shepherdRow(w)).toMatchObject({ enabled: false, off_reason: "person" });
    await expect(dispatch(["ct-1", w.ids.otherSession, true])).rejects.toThrow();
  });
});
