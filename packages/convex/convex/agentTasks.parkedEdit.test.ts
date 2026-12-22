// The owner's change wins over a run parked at a limit, for a daemon that launches from the poll as well as for one that
// launches from the claim: an edit of the trigger's agent, account, profile or definition drops the parked session in
// the edit itself, and the poll hands out the claim's answer for a parked trigger (an older daemon reads nothing else).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { TOKEN, fixedParked, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const PARKED = "11111111-2222-3333-4444-555555555555";
const run = { ...fixedParked, session_id: PARKED };
const parkedTask = (w: any, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { parked_run_session_uuid: PARKED, cc_account: "work", ...extra })));
const edit = (w: any, id: any, fields: Record<string, unknown>) => w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, ...fields });
const polled = async (w: any) => ((await w.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN })) as any[])[0];

describe("an edit of a parked trigger", () => {
  for (const [what, fields] of [
    ["the account", { cc_account: "spare" }],
    ["the pin taken off", { cc_account: "" }],
    ["a profile", { claude_profile: "claude-go", cc_account: "" }],
    ["the agent", { agent_type: "codex", cc_account: "" }],
    ["the agent definition", { agent_definition: "scout" }],
  ] as const) {
    test(`${what} drops the parked session on the row itself, so the poll of an older daemon has none`, async () => {
      const w = await pinWorld([run], { device: { claude_profiles: { hash: "h", collected_at: 1, can_launch: true, profiles: [{ id: "claude-go", models: [] }], live_profile: true } } });
      await w.t.run((ctx: any) => ctx.db.insert("agent_definitions", { user_id: w.ids.user, workspace: `user:${w.ids.user}`, short_id: "ad-scout", name: "scout", description: "d", created_at: 1 }));
      const id = await parkedTask(w);
      await edit(w, id, fields);
      expect((await w.row(id)).parked_run_session_uuid).toBeUndefined();
      expect((await polled(w)).parked_run_session_uuid).toBeUndefined();
    });
  }

  test("an edit of anything else keeps it, and so does one that sets what the trigger already has", async () => {
    const w = await pinWorld([run]);
    const id = await parkedTask(w);
    await edit(w, id, { prompt: "a better prompt", title: "renamed" });
    await edit(w, id, { cc_account: "work", agent_type: "claude" });
    expect((await w.row(id)).parked_run_session_uuid).toBe(PARKED);
  });
});

describe("the poll of a parked trigger", () => {
  test("hands out the parked session while the run is still what the trigger starts", async () => {
    const w = await pinWorld([run]);
    await parkedTask(w);
    expect(await polled(w)).toMatchObject({ parked_run_session_uuid: PARKED, cc_account: "work" });
  });

  test("hands out none once the definition names another client, as the claim would", async () => {
    const w = await pinWorld([run]);
    await w.t.run((ctx: any) => ctx.db.insert("agent_definitions", { user_id: w.ids.user, workspace: `user:${w.ids.user}`, short_id: "ad-scout", name: "scout", description: "d", created_at: 1, agent: "opencode" }));
    await parkedTask(w, { agent_type: undefined, agent_definition: "scout", cc_account: undefined });
    expect((await polled(w)).parked_run_session_uuid).toBeUndefined();
  });

  test("hands out the account a person moved the run to, not the trigger's", async () => {
    const w = await pinWorld([run]);
    await w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare", conversation_ids: [w.ids.convs[0]] });
    await parkedTask(w);
    expect(await polled(w)).toMatchObject({ parked_run_session_uuid: PARKED, cc_account: "spare" });
  });

  test("leaves a trigger with no parked run exactly as it is", async () => {
    const w = await pinWorld([run]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { cc_account: "work" })));
    expect(await polled(w)).toEqual(await w.row(id));
  });
});
