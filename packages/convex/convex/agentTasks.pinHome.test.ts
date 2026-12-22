// A trigger's pin goes only to the conversation of the run a claim spawned. The session a trigger was armed from, a
// session that existed before the claim, and one a hand-typed `cast trigger complete` names are never pinned.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { TOKEN, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const pinned = (r: any) => ({ account: r?.cc_account, fixed: r?.cc_pin_fixed, task: r?.agent_task_id });
const later = () => Date.now() + 60_000;

describe("which conversation takes a trigger's pin", () => {
  test("completing by hand from the arming session leaves it unpinned", async () => {
    const w = await pinWorld([{ session_id: "home", cc_account: "fleet", cc_account_auto: true }]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { cc_account: "work", created_by_conversation_id: w.ids.convs[0], firing_claimed_at: Date.now() - 1000 })));
    await w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: id, summary: "done by hand", run_session_uuid: "home" });
    expect(pinned(await w.row(w.ids.convs[0]))).toMatchObject({ account: "fleet", fixed: undefined });
  });

  test("the daemon's link pins the run it spawned, and not the arming session or one from before the claim", async () => {
    const w = await pinWorld([{ session_id: "home" }, { session_id: "old" }, { session_id: "run" }]);
    const mk = (extra: Record<string, unknown>) => w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { cc_account: "work", ...extra })));
    // The claim came after "old" and "home" existed, and "run" was born with it (convex-test's creation times only rise).
    const run = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ids.user, agent_type: "claude_code", status: "active", owner_device_id: "dev", started_at: Date.now(), updated_at: Date.now(), message_count: 1, session_id: "born", project_path: "/r" }));
    const claimedAt = (await w.row(run))._creationTime;
    const id = await mk({ created_by_conversation_id: w.ids.convs[0], firing_claimed_at: claimedAt });
    for (const session of ["home", "old", "born"]) await w.t.mutation(api.agentTasks.linkRunConversation, { api_token: TOKEN, task_id: id, run_session_uuid: session });
    expect(pinned(await w.row(w.ids.convs[0]))).toMatchObject({ fixed: undefined });
    expect(pinned(await w.row(w.ids.convs[1]))).toMatchObject({ fixed: undefined });
    expect(pinned(await w.row(run))).toEqual({ account: "work", fixed: true, task: id });
  });

  test("a run being resumed keeps its pin even though it began before this claim", async () => {
    const w = await pinWorld([{ session_id: "u1" }]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { schedule_type: "recurring", interval_ms: 86400000, cc_account: "work", last_run_session_uuid: "u1", firing_claimed_at: later() })));
    await w.t.mutation(api.agentTasks.linkRunConversation, { api_token: TOKEN, task_id: id, run_session_uuid: "u1" });
    expect(pinned(await w.row(w.ids.convs[0]))).toMatchObject({ account: "work", fixed: true });
  });

  test("a pin taken off the trigger leaves the live run on the pin it started with", async () => {
    const w = await pinWorld([{ session_id: "u1", cc_account: "work", cc_pin_fixed: true }]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { schedule_type: "recurring", interval_ms: 86400000, last_run_session_uuid: "u1", firing_claimed_at: Date.now() - 1000 })));
    await w.t.mutation(api.agentTasks.linkRunConversation, { api_token: TOKEN, task_id: id, run_session_uuid: "u1" });
    expect(pinned(await w.row(w.ids.convs[0]))).toMatchObject({ account: "work", fixed: true });
    const other = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-2", cc_account: "spare", last_run_session_uuid: "u1", firing_claimed_at: Date.now() - 1000 })));
    await w.t.mutation(api.agentTasks.linkRunConversation, { api_token: TOKEN, task_id: other, run_session_uuid: "u1" });
    expect((await w.row(w.ids.convs[0])).cc_account).toBe("work");
  });
});
