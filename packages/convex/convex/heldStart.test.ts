// A start refused for its account is saved on the machine that refused it
// (cli/src/accountStartHold.ts). The row remembers which start_session that was,
// so a move takes the start with it and a delete removes the saved copy.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";
import { reapEmptyConversation } from "./cleanup";
import { recentConversationCommands } from "./daemonCommandUtils";
import { deleteTemporarySessionRows } from "./lib/temporarySessions";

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
  const run = (fn: (ctx: any) => Promise<any>) => t.run(fn);
  const row = () => run((ctx) => ctx.db.get(ids.conv));
  /** A report with neither a result nor an error: the machine opened nothing. */
  const skip = (command_id: Id<"daemon_commands">) => t.mutation(api.users.reportCommandResult, { api_token: presentToken("secret", "old"), command_id });
  /** The starts and kills a machine would be handed now. */
  const pending = async (device_id: string) =>
    (await t.query(api.users.getMyPendingCommands, { api_token: presentToken("secret", "old"), device_id })).filter((c: any) => c.command !== "release_session" && c.id !== ids.start);
  /** The newest queued start_session. */
  const latest = () => run(async (ctx) => (await ctx.db.query("daemon_commands").order("desc").collect()).find((c: any) => c.command === "start_session" && c._id !== ids.start)._id as Id<"daemon_commands">);
  const held = async () => {
    await report(ids.start, REFUSED);
  };
  return { t, ...ids, as, report, sent, move, run, row, skip, pending, latest, held };
}

describe("moving a held spawn", () => {
  test("the new machine is sent the refused start, and the old one drops its copy", async () => {
    const { conv, start, report, sent, move } = await setup();
    await report(start, REFUSED);
    await move();
    expect(await sent("start_session")).toEqual([{ device: "new", ...START, conversation_id: conv, project_path: "/src/repo", owner_only: true, held_on: [expect.objectContaining({ device_id: "old" })] }]);
    expect(await sent("resume_session")).toEqual([]);
    expect((await sent("release_session"))[0].drop_start).toBeUndefined();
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

const DAYS = 24 * 60 * 60 * 1000;
const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));
afterEach(() => setSystemTime());

describe("what clears a held start", () => {
  test("a report with no result and no error does not", async () => {
    const { start, held, skip, row } = await setup();
    await held();
    await skip(start);
    expect((await row()).held_start).toBe(start);
  });

  test("nor a success from a machine that no longer owns the session", async () => {
    const { start, held, report, move, row, latest, sent } = await setup();
    await held();
    await move();
    await report(start);
    expect((await row()).held_start).toBe(await latest());
    expect((await sent("drop_start"))).toEqual([]);
  });

  test("a live session registering does, and the waiting start is not handed out", async () => {
    const { t, conv, held, move, row, pending } = await setup();
    await held();
    await move();
    await t.mutation(api.managedSessions.registerManagedSession, { api_token: presentToken("secret", "old"), session_id: "sess1", pid: 1, conversation_id: conv, device_id: "new" });
    expect((await row()).held_start).toBeUndefined();
    expect(await pending("new")).toEqual([]);
  });
});

describe("a moved start waits for its machine", () => {
  test("it is still handed out days later, until it is reported", async () => {
    const { held, move, pending, latest } = await setup();
    await held();
    await move();
    const id = await latest();
    later(30 * DAYS);
    expect((await pending("new")).map((c: any) => c.id)).toEqual([id]);
    expect((await pending("new")).map((c: any) => c.id)).toEqual([id]);
    expect(JSON.parse((await pending("new"))[0].args!).owner_only).toBe(true);
  });

  test("the old machine drops its copy only once the new one reports a result", async () => {
    const { held, move, report, sent, latest, row } = await setup();
    await held();
    await move();
    expect((await sent("drop_start"))).toEqual([]);
    await report(await latest());
    expect((await sent("drop_start"))).toMatchObject([{ device: "old" }]);
    expect((await row()).held_start).toBeUndefined();
  });

  test("a move back cancels it, and the old machine gets its start again", async () => {
    const { run, held, move, pending, latest, report, sent } = await setup();
    await held();
    await move();
    const first = await latest();
    await move("old");
    expect((await run((ctx) => ctx.db.get(first))).error).toBe("superseded");
    expect(await pending("new")).toEqual([]);
    const second = await latest();
    expect((await pending("old")).map((c: any) => c.id)).toEqual([second]);
    await report(second);
    // The new machine may have saved the first start and not yet said so.
    expect(await sent("drop_start")).toMatchObject([{ device: "new", ids: [first] }]);
  });

  test("a killed session's start is not handed out", async () => {
    const { conv, run, held, move, pending } = await setup();
    await held();
    await move();
    await run((ctx) => ctx.db.patch(conv, { inbox_killed_at: Date.now() }));
    expect(await pending("new")).toEqual([]);
  });

  test("the heartbeat leaves it pending and still expires the rest", async () => {
    const { t, me, run, held, move, latest } = await setup();
    await held();
    await move();
    const id = await latest();
    const waiting = await run((ctx) => ctx.db.get(id));
    const plain = await run(async (ctx) => {
      for (let i = 0; i < 60; i++) await ctx.db.insert("daemon_commands", { user_id: me, command: "kill_session", args: "{}", created_at: 1, target_device_id: "gone", waits_for_device: true });
      return ctx.db.insert("daemon_commands", { user_id: me, command: "resume_session", args: "{}", created_at: 1 });
    });
    later(DAYS);
    await t.mutation(api.users.daemonHeartbeat, { api_token: presentToken("secret", "old"), device_id: "old", version: "1", platform: "linux", pid: 1 });
    expect((await run((ctx) => ctx.db.get(plain))).error).toBe("expired_ttl");
    expect((await run((ctx) => ctx.db.get(waiting._id))).executed_at).toBeUndefined();
  });

  test("removing its machine closes it", async () => {
    const { t, me, run, held, move, latest } = await setup();
    await held();
    await move();
    const id = await latest();
    await t.mutation(internal.capabilityState.deleteDeviceState, { user_id: me, device_id: "new" });
    expect((await run((ctx) => ctx.db.get(id))).error).toBe("device_removed");
  });

  test("the web counts it as the move's progress", async () => {
    const { me, conv, run, held, move } = await setup();
    await held();
    await move();
    const rows = await run((ctx) => recentConversationCommands(ctx, me, conv));
    expect(rows.map((c: any) => c.command)).toContain("start_session");
  });
});

describe("the other ways a held session is deleted", () => {
  const kill = (device: string, conv: Id<"conversations">) => ({ device, conversation_id: conv, session_id: "sess1", cause: "delete" });

  test("after a move, every machine with a copy is killed, however late, and the start is cancelled", async () => {
    const { conv, me, as, held, move, sent, pending } = await setup();
    await held();
    await move();
    await as(me).mutation(api.users.deleteConversationsForPath, { path_prefix: "/src" });
    expect((await sent("kill_session")).sort((a: any, b: any) => a.device.localeCompare(b.device))).toEqual([kill("new", conv), kill("old", conv)]);
    later(30 * DAYS);
    for (const device of ["old", "new"]) expect((await pending(device)).map((c: any) => c.command)).toEqual(["kill_session"]);
  });

  test("a temporary session", async () => {
    const { conv, me, run, held, sent } = await setup();
    await held();
    await run(async (ctx) => {
      const id = await ctx.db.insert("temporary_sessions", { user_id: me, conversation_id: conv, session_id: "sess1", phase: "deleting", created_at: 1 });
      await deleteTemporarySessionRows(ctx, await ctx.db.get(id), { left: 1000 });
    });
    expect(await sent("kill_session")).toEqual([kill("old", conv)]);
  });

  test("delete by project hash", async () => {
    const { conv, me, as, held, sent } = await setup();
    await held();
    await as(me).mutation(api.conversations.deleteByProjectHash, { project_hash: "h", conv_id: conv });
    expect(await sent("kill_session")).toEqual([kill("old", conv)]);
  });

  test("an empty session reaped", async () => {
    const { conv, run, held, sent } = await setup();
    await held();
    await run(async (ctx) => reapEmptyConversation(ctx, await ctx.db.get(conv)));
    expect(await sent("kill_session")).toEqual([kill("old", conv)]);
  });

  test("the Cursor bulk delete", async () => {
    const { t, conv, me, run, held, sent } = await setup({ agent_type: "cursor" });
    await held();
    await run((ctx) => ctx.db.patch(me, { staff: true }));
    await t.withIdentity({ subject: `${me}|session`, email: "me@x.dev" }).mutation(api.cleanup.deleteCursorConversationsWithMessages, {});
    expect(await sent("kill_session")).toEqual([kill("old", conv)]);
  });
});

describe("who still holds a copy", () => {
  const drops = async (sent: (command: string) => Promise<any[]>) => (await sent("drop_start")).map((c: any) => c.device);
  const register = (t: any, conv: Id<"conversations">, device_id: string) =>
    t.mutation(api.managedSessions.registerManagedSession, { api_token: presentToken("secret", "old"), session_id: "sess1", pid: 1, conversation_id: conv, device_id });

  test("the normal delete kills every machine with one, however late", async () => {
    const { conv, me, as, held, move, sent, pending } = await setup();
    await held();
    await move();
    await as(me).mutation(api.sessionDelete.deleteSession, { conversation_id: conv });
    later(30 * DAYS);
    expect((await sent("kill_session")).filter((c: any) => c.cause === "delete" && c.device).map((c: any) => c.device).sort()).toEqual(["new", "old"]);
    expect((await pending("old")).map((c: any) => c.command)).toEqual(["kill_session"]);
  });

  test("a machine whose replay failed for another reason is still known to hold it", async () => {
    const { start, held, report, move, sent, latest } = await setup();
    await held();
    await report(start, "worktree could not be made");
    await move();
    await report(await latest());
    expect(await drops(sent)).toEqual(["old"]);
  });

  test("a different start bringing the session up drops the copies", async () => {
    const { me, conv, run, held, move, report, sent } = await setup();
    await held();
    await move();
    const fresh = await run((ctx) => ctx.db.insert("daemon_commands", { user_id: me, command: "start_session", args: JSON.stringify({ agent_type: "codex", conversation_id: conv }), created_at: Date.now(), target_device_id: "new" }));
    await report(fresh);
    expect(await drops(sent)).toEqual(["old"]);
  });

  test("a different start refused for its account keeps them known", async () => {
    const { me, conv, run, held, move, report, sent, as, pending } = await setup();
    await held();
    await move();
    const fresh = await run((ctx) => ctx.db.insert("daemon_commands", { user_id: me, command: "start_session", args: JSON.stringify({ ...START, conversation_id: conv }), created_at: Date.now(), target_device_id: "new" }));
    await report(fresh, REFUSED);
    await as(me).mutation(api.users.deleteConversationsForPath, { path_prefix: "/src" });
    expect((await sent("kill_session")).map((c: any) => c.device).sort()).toEqual(["new", "old"]);
    expect((await pending("new")).map((c: any) => c.command)).toEqual(["kill_session"]);
  });

  test("registration on the destination closes the waiting start and drops the old copy", async () => {
    const { t, conv, held, move, sent, run, latest } = await setup();
    await held();
    await move();
    const id = await latest();
    await register(t, conv, "new");
    const start = await run((ctx) => ctx.db.get(id));
    expect(start.executed_at).toBeGreaterThan(0);
    expect(start.error).toBeUndefined();
    expect(await drops(sent)).toEqual(["old"]);
  });

  test("registration elsewhere supersedes the start waiting on the offline destination", async () => {
    const { t, conv, held, move, row, run, latest } = await setup();
    await held();
    await move();
    const id = await latest();
    later(3 * 60_000);
    await register(t, conv, "old");
    expect((await row()).owner_device_id).toBe("old");
    const start = await run((ctx) => ctx.db.get(id));
    expect(start.executed_at).toBeGreaterThan(0);
    expect(start.error).toBe("superseded");
  });
});

describe("the release that drops the old copy", () => {
  /** The drop releases a machine would be handed now. */
  const drops = async (t: any, device_id: string) =>
    (await t.query(api.users.getMyPendingCommands, { api_token: presentToken("secret", "old"), device_id }))
      .filter((c: any) => c.command === "drop_start").map((c: any) => JSON.parse(c.args).ids);
  const startedOnNew = async () => {
    const s = await setup();
    await s.held();
    await s.move();
    await s.report(await s.latest());
    return s;
  };

  test("waits for a machine that was away, and names the start it saved", async () => {
    const { t, start } = await startedOnNew();
    later(30 * DAYS);
    expect(await drops(t, "old")).toEqual([[start]]);
    expect(await drops(t, "old")).toEqual([[start]]);
  });

  test("reaches a machine the session is back on, and nothing starts it again there", async () => {
    const { t, move, start, sent } = await startedOnNew();
    const before = (await sent("start_session")).length;
    await move("old");
    later(30 * DAYS);
    expect(await drops(t, "old")).toEqual([[start]]);
    expect(await sent("start_session")).toHaveLength(before);
  });

  test("also reaches a machine whose refusal was reported after the session had left it", async () => {
    const { t, held, move, latest, report } = await setup();
    await held();
    await move("new");
    const unreported = await latest();
    await move("old");
    await report(unreported, REFUSED);
    await report(await latest());
    expect(await drops(t, "new")).toEqual([[unreported]]);
  });

  test("still goes once the session is deleted", async () => {
    const { t, conv, run, start } = await startedOnNew();
    await run((ctx) => ctx.db.delete(conv));
    later(30 * DAYS);
    expect(await drops(t, "old")).toEqual([[start]]);
  });

  test("an ordinary release waits for its machine too, and is gone once the session is back there", async () => {
    const { t, conv, run, move } = await setup();
    await move();
    const releases = async () => (await t.query(api.users.getMyPendingCommands, { api_token: presentToken("secret", "old"), device_id: "old" })).filter((c: any) => c.command === "release_session");
    later(30 * DAYS);
    expect(await releases()).toHaveLength(1);
    await run((ctx) => ctx.db.patch(conv, { owner_device_id: "old" }));
    expect(await releases()).toEqual([]);
  });
});

describe("a switch that gave up while the held start was still running again", () => {
  // What the daemon answers then (cli accountStartHold.ts startArgs): the switch is its saved start from here on.
  const STILL_ENDING = "the session's earlier start is still ending; try again in a minute";
  const STOPPED = "the session was stopped before it started";
  const SPAWN = { model: "opus", effort: "high", worktree_name: "fix-login", definition: { name: "reviewer" } };
  /** A held spawn, then a switch: a start that says nothing of how the session was spawned. */
  const switched = async (to: Record<string, unknown>, error = STILL_ENDING) => {
    const s = await setup();
    await s.run((ctx) => ctx.db.patch(s.start, { args: JSON.stringify({ ...START, ...SPAWN, conversation_id: s.conv }) }));
    await s.held();
    const next = await s.run((ctx) => ctx.db.insert("daemon_commands", {
      user_id: s.me, command: "start_session", args: JSON.stringify({ conversation_id: s.conv, ...to }), created_at: Date.now(), target_device_id: "old",
    })) as Id<"daemon_commands">;
    await s.report(next, error);
    return { ...s, next, moved: async () => {
      const id = await s.latest();
      return JSON.parse((await s.run((ctx) => ctx.db.get(id))).args);
    } };
  };

  for (const error of [STILL_ENDING, STOPPED]) test(`a move sends the new agent's start, in the spawn's worktree and definition: ${error}`, async () => {
    const { move, moved } = await switched({ agent_type: "codex" }, error);
    await move();
    const args = await moved();
    expect(args).toMatchObject({ agent_type: "codex", isolated: true, worktree_name: "fix-login", definition: { name: "reviewer" }, owner_only: true });
    for (const key of ["model", "effort", "cc_account", "cc_account_required"]) expect(args).not.toHaveProperty(key);
  });

  test("a move after a model switch sends the new model and keeps the effort", async () => {
    const { move, moved } = await switched({ agent_type: "claude", model: "sonnet" });
    await move();
    expect(await moved()).toMatchObject({ agent_type: "claude", model: "sonnet", effort: "high", definition: { name: "reviewer" } });
  });

  test("a second move sends it too", async () => {
    const { move, moved } = await switched({ agent_type: "codex" });
    await move();
    await move("old");
    expect(await moved()).toMatchObject({ agent_type: "codex", worktree_name: "fix-login" });
  });

  test("a switch refused for its own account keeps the spawn's definition on a move", async () => {
    const { move, moved } = await switched({ agent_type: "claude", cc_account: "home", cc_account_required: true }, REFUSED);
    await move();
    expect(await moved()).toMatchObject({ cc_account: "home", model: "opus", worktree_name: "fix-login", definition: { name: "reviewer" } });
  });

  test("the old machine is told to drop the switch it saved once the new one is up", async () => {
    const { start, next, move, latest, report, sent } = await switched({ agent_type: "codex" });
    await move();
    await report(await latest());
    expect(await sent("drop_start")).toMatchObject([{ device: "old", ids: [start, next] }]);
  });

  test("a switch that failed for another reason leaves the held start, as on the machine", async () => {
    const { start, row } = await switched({ agent_type: "codex" }, "worktree could not be made");
    expect((await row()).held_start).toBe(start);
  });

  test("a switch that gave up on a machine the session has left leaves the moved start", async () => {
    const { next, report, move, latest, row } = await switched({ agent_type: "codex" }, "worktree could not be made");
    await move();
    await report(next, STILL_ENDING);
    expect((await row()).held_start).toBe(await latest());
  });
});
