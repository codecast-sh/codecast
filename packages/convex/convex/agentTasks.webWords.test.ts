// The web form reads the server's refusal as it is, so what it says names no command line flag, and the command line's
// own sentence is the one `cast trigger update` still gets.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { TOKEN, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

describe("a refused edit from the web", () => {
  test("says it in plain words, and the command line keeps its flags", async () => {
    const w = await pinWorld([]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_type: "claude", cc_account: "work" })));
    const web = await w.as.mutation(api.agentTasks.webUpdate, { task_id: id, agent_type: "codex" }).catch((e: Error) => e);
    expect(String((web as Error).message)).toContain("codex runs take no Claude account. Remove the account, or run it as claude");
    expect(String((web as Error).message)).not.toContain("--account");
    await expect(w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, agent_type: "codex" })).rejects.toThrow("--account is for claude runs");
    expect((await w.row(id)).agent_type).toBe("claude");
  });

  test("the pin goes in the same save as the agent that cannot take it", async () => {
    const w = await pinWorld([]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_type: "claude", cc_account: "work" })));
    expect(await w.as.mutation(api.agentTasks.webUpdate, { task_id: id, agent_type: "codex", cc_account: "" })).toBe(true);
    const row = await w.row(id);
    expect(row.agent_type).toBe("codex");
    expect(row.cc_account).toBeUndefined();
  });

  test("a read-only definition the web never held is refused with its name, in plain words", async () => {
    const w = await pinWorld([]);
    await w.t.mutation(api.agentDefinitions.upsert, { api_token: TOKEN, name: "auditor", description: "d", mode: "propose" });
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_type: "claude", agent_definition: "auditor", mode: "apply" })));
    const e = (await w.as.mutation(api.agentTasks.webUpdate, { task_id: id, agent_type: "codex" }).catch((x: Error) => x)) as Error;
    expect(e.message).toContain('the definition "auditor" is read-only. Run it as claude');
    expect(e.message).not.toMatch(/--|cast /);
  });

  test("a copy that cannot run is refused in plain words too", async () => {
    const w = await pinWorld([]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_type: "claude", cc_account: "work" })));
    const e = (await w.as.mutation(api.agentTasks.webCreate, { prompt: "p", schedule_type: "once", run_at: Date.now() + 60_000, agent_type: "codex", copy_of: { task_id: id, cc_account: "work" } }).catch((x: Error) => x)) as Error;
    expect(e.message).toContain("codex runs take no Claude account. Remove the account");
    expect(e.message).not.toContain("--account");
  });

  test("the form's awaited save carries the refusal back, saves what fits, and refuses a trigger that has ended", async () => {
    const w = await pinWorld([]);
    await w.t.mutation(api.agentDefinitions.upsert, { api_token: TOKEN, name: "auditor", description: "d", mode: "propose" });
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_type: "claude", cc_account: "work", agent_definition: "auditor", mode: "apply" })));
    const save = (fields: Record<string, unknown>) => w.as.mutation(api.dispatch.dispatch, { action: "editTriggerChecked", args: [id, fields] });
    await expect(save({ agent_type: "codex", cc_account: "" })).rejects.toThrow('the definition "auditor" is read-only. Run it as claude');
    expect(await w.row(id)).toMatchObject({ agent_type: "claude", cc_account: "work" });
    await save({ cc_account: "" });
    expect((await w.row(id)).cc_account).toBeUndefined();
    await w.t.run((ctx: any) => ctx.db.patch(id, { status: "completed" }));
    await expect(save({ title: "Later" })).rejects.toThrow("can no longer be edited");
  });
});
