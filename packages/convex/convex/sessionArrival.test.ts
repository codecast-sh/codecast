// A session that moves between machines (lib/moveOrder.ts, sessionArrival.ts): the agent it leaves behind ends before the
// new one starts, a move back restores its id and folder, a move that cannot be finished hands it back, and an older copy
// that ends does not end the conversation. Rows only: no machine is touched.
// Run: bun test convex/sessionArrival.test.ts
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import { formatMachineSwitchNotice, parseMachineSwitchNotice } from "@codecast/shared/contracts";
import { applyHideTransition } from "./cleanup";
import { killConversation } from "./conversations";
import { performReassignToDevice, performReparentSessionToDevice } from "./devices";
import { MOVE_HAND_BACK_MS, MOVE_WAIT_MAX_MS } from "./lib/moveOrder";
import { collectDeliverableForOwner } from "./lib/deliverableRead";
import schema from "./schema";

setDefaultTimeout(60_000);

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./sessionArrival.ts": () => import("./sessionArrival"),
  "./conversations.ts": () => import("./conversations"),
  "./managedSessions.ts": () => import("./managedSessions"),
  "./users.ts": () => import("./users"),
};

const HOME_A = "/home/ana/src/app";

async function world(opts: { oldSeenMs?: number } = {}) {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ana" });
    const machine = (device_id: string, seen: number) => ctx.db.insert("devices", { user_id: user, device_id, label: device_id, platform: "linux", is_remote: true, last_seen: now - seen } as any);
    await machine("old-box", opts.oldSeenMs ?? 1_000);
    await machine("new-box", 1_000);
    await machine("third-box", 1_000);
    const conv = await ctx.db.insert("conversations", {
      user_id: user, session_id: "id-old", agent_type: "claude_code", status: "active", is_private: true, message_count: 2, started_at: now - 9_000, updated_at: now - 9_000,
      owner_device_id: "old-box", project_path: HOME_A, git_root: HOME_A,
    } as any);
    await ctx.db.insert("pending_messages", { conversation_id: conv, from_user_id: user, owner_user_id: user, content: "go on", status: "pending", created_at: now, retry_count: 0 } as any);
    return { user, conv };
  });
  const me = t.withIdentity({ subject: `${ids.user}|test` });
  const move = (to: string) => t.run((ctx) => performReparentSessionToDevice(ctx, ids.user, { session_id: String(ids.conv), device_id: to }));
  const runHere = (to: string) => t.run((ctx) => performReassignToDevice(ctx, ids.user, { conversation_id: ids.conv, device_id: to }));
  const row = (): Promise<any> => t.run((ctx) => ctx.db.get(ids.conv));
  const commands = (): Promise<any[]> => t.run((ctx) => ctx.db.query("daemon_commands").collect());
  const last = async (command: string, device: string) => (await commands()).filter((c) => c.command === command && c.target_device_id === device).at(-1);
  const deliverable = (device: string): Promise<any[]> => t.run((ctx) => collectDeliverableForOwner(ctx, ids.user, device));
  /** What users.reportCommandResult does with a machine's answer to its release. */
  const answer = async (device: string) => {
    const release = await last("release_session", device);
    const { settleRelease } = await import("./lib/moveOrder");
    await t.run(async (ctx) => { await ctx.db.patch(release._id, { executed_at: Date.now(), result: "{}" }); await settleRelease(ctx, release); });
  };
  const waited = (ms: number) => t.run(async (ctx) => { const c: any = await ctx.db.get(ids.conv); await ctx.db.patch(ids.conv, { move_wait: { ...c.move_wait, at: Date.now() - ms } } as any); });
  const check = async () => { const c = await row(); await t.mutation(anyApi.sessionArrival.checkMoveWait, { conversation_id: ids.conv, release: c.move_wait.release }); };
  return { t, me, ...ids, move, runHere, row, last, commands, deliverable, answer, waited, check };
}

for (const kind of ["move", "runHere"] as const) {
  test(`${kind}: neither the start nor a message reaches the new machine before the old one has ended its agent`, async () => {
    const w = await world();
    await w[kind]("new-box");
    expect((await w.last("resume_session", "new-box")).held_for_move).toBe(true);
    expect(await w.deliverable("new-box")).toEqual([]);
    expect(await w.deliverable("old-box")).toEqual([]);

    await w.answer("old-box");
    expect((await w.last("resume_session", "new-box")).held_for_move).toBeUndefined();
    expect((await w.row()).move_wait).toBeUndefined();
    expect(await w.deliverable("new-box")).toHaveLength(1);
  });
}

test("a machine that has gone quiet is not waited for, and ends its agent whenever it is back", async () => {
  const w = await world({ oldSeenMs: 10 * 60_000 });
  await w.move("new-box");
  expect((await w.last("resume_session", "new-box")).held_for_move).toBeUndefined();
  expect(await w.deliverable("new-box")).toHaveLength(1);
  expect(await w.last("release_session", "old-box")).toMatchObject({ waits_for_device: true });
});

test("a machine that goes quiet during the wait stops holding the start", async () => {
  const w = await world();
  await w.move("new-box");
  await w.check();
  expect((await w.row()).move_wait).toBeDefined();
  await w.t.run(async (ctx) => { const d: any = (await ctx.db.query("devices").collect()).find((x) => x.device_id === "old-box"); await ctx.db.patch(d._id, { last_seen: Date.now() - 10 * 60_000 }); });
  await w.check();
  expect((await w.last("resume_session", "new-box")).held_for_move).toBeUndefined();
});

test("a machine that is up and never picks its release up keeps the session, and the thread says why", async () => {
  const w = await world();
  await w.move("new-box");
  await w.waited(MOVE_HAND_BACK_MS + 1_000);
  await w.check();
  expect(await w.row()).toMatchObject({ owner_device_id: "old-box", session_id: "id-old", project_path: HOME_A });
  expect((await w.row()).move_wait).toBeUndefined();
  // The start that never went out is closed, and so is the release: the agent there goes on.
  expect(await w.last("resume_session", "new-box")).toMatchObject({ error: "superseded", executed_at: expect.any(Number) });
  expect(await w.last("release_session", "old-box")).toMatchObject({ error: "superseded" });
  const lines: any[] = await w.t.run((ctx) => ctx.db.query("messages").collect());
  expect(parseMachineSwitchNotice(lines.at(-1).content)).toMatchObject({ toLabel: "Cloud Linux (old-box)", fromLabel: "Cloud Linux (new-box)", why: "old-box did not confirm that it stopped there" });
});

test("one that picked its release up and died over it holds the start only so long", async () => {
  const w = await world();
  await w.move("new-box");
  const release = await w.last("release_session", "old-box");
  await w.t.run((ctx) => ctx.db.patch(release._id, { claimed_at: Date.now() }));
  await w.waited(MOVE_HAND_BACK_MS + 1_000);
  await w.check();
  expect(await w.row()).toMatchObject({ owner_device_id: "new-box", move_wait: expect.anything() });
  await w.waited(MOVE_WAIT_MAX_MS + 1_000);
  await w.check();
  expect((await w.row()).move_wait).toBeUndefined();
  expect((await w.last("resume_session", "new-box")).held_for_move).toBeUndefined();
});

test("moved on before the first machine answered: the third still waits for the first", async () => {
  const w = await world();
  await w.move("new-box");
  await w.move("third-box");
  expect(await w.last("resume_session", "new-box")).toMatchObject({ error: "superseded" });
  expect((await w.row()).move_wait.from_device).toBe("old-box");
  await w.answer("new-box");
  expect((await w.last("resume_session", "third-box")).held_for_move).toBe(true);
  await w.answer("old-box");
  expect((await w.last("resume_session", "third-box")).held_for_move).toBeUndefined();
});

/** The new machine starts the session under an id and a folder of its own. */
async function startedElsewhere(w: Awaited<ReturnType<typeof world>>, said: boolean) {
  await w.move("new-box");
  await w.answer("old-box");
  await w.t.run(async (ctx) => {
    await ctx.db.patch(w.conv, { session_id: "id-new", project_path: "/Users/ana/src/app", git_root: "/Users/ana/src/app" });
    if (said) await ctx.db.insert("messages", { conversation_id: w.conv, role: "assistant", content: "Done there.", timestamp: Date.now() + 5 } as any);
  });
}

for (const kind of ["move", "runHere"] as const) {
  test(`${kind} back: the session has its id and folder again`, async () => {
    const w = await world();
    await startedElsewhere(w, false);
    await w[kind]("old-box");
    expect(await w.row()).toMatchObject({ owner_device_id: "old-box", session_id: "id-old", project_path: HOME_A, git_root: HOME_A });
    const resume = JSON.parse((await w.last("resume_session", "old-box")).args);
    expect(resume).toMatchObject({ session_id: "id-old", project_path: HOME_A });
    expect(resume.force_reconstitute).toBeUndefined();
    // The copy it leaves is ended under the id it has there.
    expect(JSON.parse((await w.last("release_session", "new-box")).args).session_id).toBe("id-new");
  });
}

test("back after a turn elsewhere: the old id again, its transcript written afresh with that turn", async () => {
  const w = await world();
  await startedElsewhere(w, true);
  await w.move("old-box");
  expect((await w.row()).session_id).toBe("id-old");
  expect(JSON.parse((await w.last("resume_session", "old-box")).args)).toMatchObject({ session_id: "id-old", force_reconstitute: true });
});

test("another agent that worked under a new id keeps it, in the folder it had here", async () => {
  const w = await world();
  await w.t.run((ctx) => ctx.db.patch(w.conv, { agent_type: "codex" } as any));
  await startedElsewhere(w, true);
  await w.move("old-box");
  expect(await w.row()).toMatchObject({ session_id: "id-new", project_path: HOME_A });
});

test("a session the new machine cannot bring up goes back while the old one is up, and stays when it is not", async () => {
  const w = await world();
  await w.move("new-box");
  await w.answer("old-box");
  const command_id = (await w.last("resume_session", "new-box"))._id;
  expect(await w.me.mutation(anyApi.sessionArrival.handBack, { conversation_id: w.conv, device_id: "third-box", command_id })).toEqual({ handed_back: false });
  expect(await w.me.mutation(anyApi.sessionArrival.handBack, { conversation_id: w.conv, device_id: "new-box", command_id })).toEqual({ handed_back: true, to: "old-box" });
  expect((await w.row()).owner_device_id).toBe("old-box");
  // It does not ask to go back a second time.
  expect(JSON.parse((await w.last("resume_session", "old-box")).args).moved).toBeUndefined();

  const gone = await world({ oldSeenMs: 10 * 60_000 });
  await gone.move("new-box");
  expect(await gone.me.mutation(anyApi.sessionArrival.handBack, { conversation_id: gone.conv, device_id: "new-box", command_id: (await gone.last("resume_session", "new-box"))._id })).toEqual({ handed_back: false });
  expect((await gone.row()).owner_device_id).toBe("new-box");
});

test("a move that has completed cannot be handed back, nor one still waiting", async () => {
  const w = await world();
  await w.move("new-box");
  const resume = await w.last("resume_session", "new-box");
  const ask = () => w.me.mutation(anyApi.sessionArrival.handBack, { conversation_id: w.conv, device_id: "new-box", command_id: resume._id });
  expect(await ask()).toEqual({ handed_back: false });
  await w.answer("old-box");
  await w.t.run((ctx) => ctx.db.patch(resume._id, { executed_at: Date.now(), result: "{}" }));
  expect(await ask()).toEqual({ handed_back: false });
  expect((await w.row()).owner_device_id).toBe("new-box");
});

test("another person's machine takes it back only when they share that machine", async () => {
  for (const shared of [false, true]) {
    const w = await world();
    const ben = await w.t.run(async (ctx) => {
      const user = await ctx.db.insert("users", { name: "Ben" });
      const team = await ctx.db.insert("teams", { name: "Team", created_at: 1 } as any);
      for (const u of [w.user, user]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1 } as any);
      await ctx.db.insert("devices", { user_id: user, device_id: "ben-box", label: "ben-box", platform: "linux", last_seen: Date.now() } as any);
      if (shared) await ctx.db.insert("device_shares", { user_id: w.user, device_id: "old-box", team_id: team, shared_at: 1 } as any);
      await ctx.db.patch(w.conv, { team_id: team, workspace: `team:${team}`, is_private: false, team_visibility: "full" } as any);
      return user;
    });
    await w.t.run((ctx) => performReparentSessionToDevice(ctx, ben, { session_id: String(w.conv), device_id: "ben-box" }));
    await w.answer("old-box");
    const resume = await w.last("resume_session", "ben-box");
    expect(String((await w.row()).user_id)).toBe(String(ben));
    const back = await w.t.withIdentity({ subject: `${ben}|test` }).mutation(anyApi.sessionArrival.handBack, { conversation_id: w.conv, device_id: "ben-box", command_id: resume._id });
    expect(back.handed_back).toBe(shared);
    expect((await w.row()).owner_device_id).toBe(shared ? "old-box" : "ben-box");
    expect(!!(await w.last("resume_session", "old-box"))).toBe(shared);
  }
});

const stops = {
  kill: (w: Awaited<ReturnType<typeof world>>) => w.t.run((ctx) => killConversation(ctx, w.user, { conversation_id: w.conv, mark_completed: true })),
  close: (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx) => {
    const at = Date.now();
    const doc = await ctx.db.get(w.conv);
    await ctx.db.patch(w.conv, { inbox_dismissed_at: at });
    await applyHideTransition(ctx, doc, { inbox_dismissed_at: at }, { close: true, forceKill: true });
  }),
};
for (const [how, stop] of Object.entries(stops)) {
  test(`${how} during the wait: the held start is closed, and nothing brings the session back`, async () => {
    const w = await world();
    await w.t.run((ctx) => ctx.db.insert("messages", { conversation_id: w.conv, role: "user", content: "go", timestamp: 1 } as any));
    await w.move("new-box");
    const { move_wait } = await w.row();
    await stop(w);
    const stopped = await w.row();
    expect(stopped.move_wait).toBeUndefined();
    const start = await w.last("resume_session", "new-box");
    expect(start).toMatchObject({ error: "session_stopped", executed_at: expect.any(Number) });
    // The machine it left is still told to end its agent.
    expect((await w.last("release_session", "old-box")).executed_at).toBeUndefined();

    await w.t.mutation(anyApi.sessionArrival.checkMoveWait, { conversation_id: w.conv, release: move_wait.release });
    await w.answer("old-box");
    expect(await w.me.mutation(anyApi.sessionArrival.handBack, { conversation_id: w.conv, device_id: "new-box", command_id: start._id })).toEqual({ handed_back: false });
    expect(await w.row()).toMatchObject({ owner_device_id: "new-box", status: stopped.status });
    expect((await w.commands()).filter((c) => c.command === "resume_session" && !c.executed_at)).toEqual([]);
  });
}

test("killed while the new machine is resuming it: not handed back. A restart afterwards still starts it", async () => {
  const w = await world();
  await w.move("new-box");
  await w.answer("old-box");
  const resume = await w.last("resume_session", "new-box");
  await stops.kill(w);
  expect(await w.me.mutation(anyApi.sessionArrival.handBack, { conversation_id: w.conv, device_id: "new-box", command_id: resume._id })).toEqual({ handed_back: false });

  const again = await world();
  await again.move("new-box");
  await stops.kill(again);
  await again.me.mutation(anyApi.conversations.restartSession, { conversation_id: again.conv });
  const fresh = await again.last("resume_session", "new-box");
  expect(fresh.executed_at).toBeUndefined();
  expect(fresh.held_for_move).toBeUndefined();
});

test("a release its machine never read is closed once the session goes back there", async () => {
  const w = await world({ oldSeenMs: 10 * 60_000 });
  await w.move("new-box");
  await w.move("old-box");
  expect(await w.last("release_session", "old-box")).toMatchObject({ error: "superseded" });
});

/** The calls a machine's daemon makes, with its person's token. */
async function daemonOf(w: Awaited<ReturnType<typeof world>>) {
  const api_token = "tok-ana";
  const { hashToken } = await import("./apiTokens");
  await w.t.run(async (ctx) => { await ctx.db.insert("api_tokens", { user_id: w.user, token_hash: await hashToken(api_token), name: "cli", created_at: 1, last_used_at: 1 } as any); });
  return {
    pending: async (device_id: string): Promise<string[]> => {
      const res: any = await w.t.query(anyApi.users.getMyPendingCommands, { api_token, device_id });
      return (Array.isArray(res) ? res : res.commands).map((c: any) => c.command);
    },
    report: (command_id: string, device_id: string) => w.t.mutation(anyApi.users.reportCommandResult, { api_token, command_id, device_id, result: "{}" }),
    rename: (device_id: string, session_id: string) => w.t.mutation(anyApi.conversations.updateSessionId, { api_token, conversation_id: w.conv, session_id, device_id }),
  };
}

test("through the daemon's own calls: the new machine is handed nothing until the old one reports its release", async () => {
  const w = await world();
  const d = await daemonOf(w);
  await w.move("new-box");
  expect(await d.pending("new-box")).not.toContain("resume_session");
  expect(await d.pending("old-box")).toContain("release_session");
  await d.report((await w.last("release_session", "old-box"))._id, "old-box");
  expect(await d.pending("new-box")).toContain("resume_session");
});

test("a machine the session has left cannot rename it", async () => {
  const w = await world();
  const d = await daemonOf(w);
  await w.move("new-box");
  await d.rename("old-box", "late");
  expect((await w.row()).session_id).toBe("id-old");
  await d.rename("new-box", "id-new");
  expect((await w.row()).session_id).toBe("id-new");
});

test("an older copy that ends does not finish the conversation or stop its status; the one it runs under does", async () => {
  const w = await world();
  await w.t.run(async (ctx) => {
    const { rememberSessionId } = await import("./lib/accessKeys");
    for (const m of await ctx.db.query("pending_messages").collect()) await ctx.db.delete(m._id);
    await rememberSessionId(ctx, w.conv, "id-old", "id-new");
    await ctx.db.patch(w.conv, { session_id: "id-new" });
    await ctx.db.insert("managed_sessions", { session_id: "id-new", conversation_id: w.conv, user_id: w.user, pid: 1, started_at: Date.now(), last_heartbeat: Date.now(), agent_status: "working" } as any);
  });
  const ended = (session_id?: string) => w.me.mutation(anyApi.conversations.markSessionCompleted, { conversation_id: String(w.conv), ...(session_id ? { session_id } : {}) });
  await ended("id-old");
  expect((await w.row()).status).toBe("active");
  expect(await w.me.mutation(anyApi.managedSessions.updateAgentStatus, { conversation_id: w.conv, agent_status: "stopped", session_id: "id-old", client_ts: Date.now() })).toEqual({ applied: false, reason: "older_copy" });
  await ended("id-new");
  expect((await w.row()).status).toBe("completed");
});

test("an id the row never held still ends it, and so does an end that names no copy", async () => {
  for (const id of ["never-seen", undefined]) {
    const w = await world();
    await w.t.run(async (ctx) => { for (const m of await ctx.db.query("pending_messages").collect()) await ctx.db.delete(m._id); });
    await w.me.mutation(anyApi.conversations.markSessionCompleted, { conversation_id: String(w.conv), ...(id ? { session_id: id } : {}) });
    expect((await w.row()).status).toBe("completed");
  }
});

test("the thread's line keeps its first line, so an older app reads it as before", () => {
  const plain = formatMachineSwitchNotice({ toLabel: "new-box", fromLabel: "old-box" });
  const told = formatMachineSwitchNotice({ toLabel: "new-box", fromLabel: "old-box", why: "old-box stopped taking input" });
  expect(told.split("\n")[0]).toBe(plain.split("\n")[0]);
  expect(parseMachineSwitchNotice(told)).toEqual({ toLabel: "new-box", fromLabel: "old-box", why: "old-box stopped taking input", machineChanged: true });
  expect(parseMachineSwitchNotice(plain)?.why).toBeUndefined();
});
