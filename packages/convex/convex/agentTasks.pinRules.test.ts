// Who may change a trigger's account or profile, and that the CLI's update route carries one.
import { expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { T0, TOKEN, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const MATE_TOKEN = "n".repeat(64);

/** A spawning trigger in a project a teammate may see and manage. */
async function world() {
  const w = await pinWorld([{ session_id: "home" }]);
  const id = await w.t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "T", created_at: 1, invite_code: "x" } as any);
    for (const u of [w.ids.user, w.ids.mate]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    await ctx.db.insert("api_tokens", { user_id: w.ids.mate, token_hash: await hashToken(MATE_TOKEN), name: "cli", created_at: T0, last_used_at: T0 });
    await ctx.db.patch(w.ids.convs[0], { team_id: team, is_private: false, team_visibility: "full" });
    const project = await ctx.db.insert("projects", { user_id: w.ids.user, team_id: team, workspace: `team:${team}`, title: "P", status: "active", created_at: 1, updated_at: 1 } as any);
    return ctx.db.insert("agent_tasks", taskOf(w.ids.user, {
      schedule_type: "recurring", interval_ms: 86_400_000, run_at: Date.now() + 60_000, created_by_conversation_id: w.ids.convs[0], project_id: project, project_spawn: true,
    }));
  });
  return { w, id };
}
const update = (w: any, token: string, id: any, fields: Record<string, unknown>) => w.t.mutation(api.agentTasks.updateTask, { api_token: token, task_id: id, ...fields });

test("only the owner changes the account or profile a trigger runs on, though a teammate may manage it", async () => {
  const { w, id } = await world();
  await expect(update(w, MATE_TOKEN, id, { cc_account: "work" })).rejects.toThrow(/Only the trigger's owner can change its account/);
  await expect(update(w, MATE_TOKEN, id, { claude_profile: "claude-go" })).rejects.toThrow(/Only the trigger's owner can change its profile/);
  expect([(await w.row(id)).cc_account, (await w.row(id)).claude_profile]).toEqual([undefined, undefined]);
  expect((await update(w, TOKEN, id, { cc_account: "work" })).changed).toContain("cc_account");
  await expect(update(w, MATE_TOKEN, id, { cc_account: "" })).rejects.toThrow(/Only the trigger's owner/);
  expect((await w.row(id)).cc_account).toBe("work");
  // What a teammate may change stays theirs.
  expect((await update(w, MATE_TOKEN, id, { title: "Renamed" })).changed).toEqual(["title"]);
});

test("the CLI's update route hands the account and the profile on, and clears them", async () => {
  const { w, id } = await world();
  const post = async (body: Record<string, unknown>) => {
    const res = await w.t.fetch("/cli/tasks/update", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: TOKEN, task_id: id, ...body }) });
    return res.json() as Promise<any>;
  };
  expect(await post({ cc_account: "work" })).toMatchObject({ success: true, changed: ["cc_account"] });
  expect((await w.row(id)).cc_account).toBe("work");
  expect((await post({ cc_account: "", claude_profile: "claude-go" })).changed.sort()).toEqual(["cc_account", "claude_profile"]);
  expect(await w.row(id)).toMatchObject({ claude_profile: "claude-go" });
  expect((await w.row(id)).cc_account).toBeUndefined();
});
