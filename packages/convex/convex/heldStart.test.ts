// A start refused for its account is saved on the machine that refused it
// (cli/src/accountStartHold.ts). The row remembers which start_session that was,
// so a move takes the start with it and a delete removes the saved copy.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const START = { agent_type: "claude", cc_account: "work", cc_account_required: true, isolated: true, prompt: "go" };
const REFUSED = 'Not started: Claude account "work" is not signed in';

async function setup(extra: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const me = await ctx.db.insert("users", { name: "Me", email: "me@x.dev" });
    const mate = await ctx.db.insert("users", { name: "Mate", email: "mate@x.dev" });
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME", created_at: 1, policy: { regulated_data: true } });
    for (const [user_id, role] of [[me, "admin"], [mate, "member"]]) await ctx.db.insert("team_memberships", { user_id, team_id: team, role, joined_at: 1 });
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken("secret"), name: "old", created_at: 1, last_used_at: 1, device_id: "old" });
    for (const device_id of ["old", "new"]) await ctx.db.insert("devices", { user_id: me, device_id, label: device_id, last_seen: Date.now() });
    const conv = await ctx.db.insert("conversations", {
      user_id: me, team_id: team, agent_type: "claude_code", session_id: "sess1", owner_device_id: "old",
      project_path: "/src/repo", started_at: 1, updated_at: 1, message_count: 0, status: "completed", ...extra,
    });
    const start = await ctx.db.insert("daemon_commands", {
      user_id: me, command: "start_session", args: JSON.stringify({ ...START, conversation_id: conv }), created_at: 1, target_device_id: "old",
    });
    await ctx.db.insert("session_owners", { conversation_id: conv, user_id: mate, added_by: me, added_at: 1 });
    return { me, mate, team, conv, start };
  });
  const as = (u: Id<"users">) => t.withIdentity({ subject: `${u}|session` });
  const report = (command_id: Id<"daemon_commands">, error?: string) =>
    t.mutation(api.users.reportCommandResult, { api_token: presentToken("secret", "old"), command_id, ...(error ? { error } : { result: "{}" }) });
  const sent = (command: string) =>
    t.run(async (ctx: any) => (await ctx.db.query("daemon_commands").collect())
      .filter((c: any) => c.command === command && c._id !== ids.start)
      .map((c: any) => ({ device: c.target_device_id, ...JSON.parse(c.args) })));
  const move = (device_id = "new") => as(ids.me).mutation(api.devices.reassignToDevice, { conversation_id: ids.conv, device_id });
  return { t, ...ids, as, report, sent, move };
}

describe("moving a held spawn", () => {
  test("the new machine is sent the refused start, and the old one drops its copy", async () => {
    const { conv, start, report, sent, move } = await setup();
    await report(start, REFUSED);
    await move();
    expect(await sent("start_session")).toEqual([{ device: "new", ...START, conversation_id: conv, project_path: "/src/repo" }]);
    expect(await sent("resume_session")).toEqual([]);
    expect(await sent("release_session")).toMatchObject([{ device: "old", drop_start: true }]);
  });

  test("a session whose start came up is resumed, as before", async () => {
    const { start, report, sent, move } = await setup();
    await report(start, REFUSED);
    await report(start); // the saved start ran once the account worked
    await move();
    expect(await sent("start_session")).toEqual([]);
    expect(await sent("resume_session")).toHaveLength(1);
    expect((await sent("release_session"))[0].drop_start).toBeUndefined();
  });

  test("a teammate's held spawn is not moved, and the reason is said", async () => {
    const { t, conv, start, mate, report, as, sent } = await setup();
    await report(start, REFUSED);
    await t.run(async (ctx: any) => ctx.db.insert("devices", { user_id: mate, device_id: "mates", label: "mates", last_seen: Date.now() }));
    await expect(as(mate).mutation(api.devices.reassignToDevice, { conversation_id: conv, device_id: "mates" })).rejects.toThrow(/has not started/);
    expect(await sent("resume_session")).toEqual([]);
    expect(await t.run((ctx: any) => ctx.db.get(conv))).toMatchObject({ owner_device_id: "old" });
  });

  test("the move that carries a transcript over says there is none yet", async () => {
    const { conv, start, me, as, report, sent } = await setup();
    await report(start, REFUSED);
    await expect(as(me).mutation(api.devices.moveToRemote, { conversation_id: conv, to_device_id: "new" })).rejects.toThrow(/has not started/);
    expect(await sent("move_to_device")).toEqual([]);
  });
});

describe("deleting a held spawn", () => {
  const dropped = (conv: Id<"conversations">) => [{ device: "old", conversation_id: conv, session_id: "sess1", cause: "delete" }];

  test("deleting its folder kills it, so the machine drops the saved start", async () => {
    const { conv, start, me, as, report, sent } = await setup();
    await report(start, REFUSED);
    await as(me).mutation(api.users.deleteConversationsForPath, { path_prefix: "/src" });
    expect(await sent("kill_session")).toEqual(dropped(conv));
  });

  test("a team delete of the inactive session does too", async () => {
    const { t, conv, start, team, me, as, report, sent } = await setup();
    await report(start, REFUSED);
    await as(me).mutation(api.regulatedDeletion.destroyTeam, { team_id: team, confirm_name: "Acme" });
    for (let i = 0; i < 600 && (await t.run((ctx: any) => ctx.db.get(team))); i++) {
      await new Promise((r) => setTimeout(r, 15));
      await t.finishInProgressScheduledFunctions();
    }
    expect(await sent("kill_session")).toEqual(dropped(conv));
  });

  test("so does removing its row by session id", async () => {
    const { t, conv, start, report, sent } = await setup();
    await report(start, REFUSED);
    await t.mutation(internal.cleanup.deleteConversationBySessionId, { session_id: "sess1" });
    expect(await sent("kill_session")).toEqual(dropped(conv));
  });
});
