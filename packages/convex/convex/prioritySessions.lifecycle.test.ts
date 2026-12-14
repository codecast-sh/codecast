// A priority session's lifecycle (pl-1202 "Code-side lifecycle", ct-110183):
// create starts it, a first session over filed work gets the migration
// message, the migration walks one priority at a time on the session's first
// pin, restore wakes and set aside / snooze / merge put it to sleep, focus
// never holds it, it may not stash or kill what is live, and its person may
// delete it. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { performSetThreadState } from "./conversations";
import { doCreate } from "./priorityCreate";
import { focusExplain } from "./lib/priorityFocus";
import { deleteSessionAsOwner } from "./sessionDelete";
import type { Id } from "./_generated/dataModel";

setDefaultTimeout(60_000);

const pri = (api as any).priorities;
const ps = (internal as any).prioritySessions;
const ADA = "cc_test_prilife_ada";
const NOW = Date.now();
const DAY = 86_400_000;
const MIGRATION = "This priority isn't new.";

/**
 * Ada (priority_sessions on) and Bea (off) share team Acme (priorities on).
 * Ada has an always-on host and pri-1 (#1) and pri-2 (#2), both active with
 * no session; pri-1 has her session jx7ada1 filed under it, pri-2 a task.
 */
async function world(opts: { flag?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const ada = await ctx.db.insert("users", { name: "Ada", ...(opts.flag === false ? {} : { experiments: ["priority_sessions"] }) });
    const bea = await ctx.db.insert("users", { name: "Bea" });
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, features: { priorities: true } });
    for (const u of [ada, bea]) await ctx.db.insert("team_memberships", { user_id: u, team_id: acme, role: "member", joined_at: 1 });
    await ctx.db.insert("api_tokens", { user_id: ada, token_hash: await hashToken(ADA), name: "cli", created_at: NOW, last_used_at: NOW });
    await ctx.db.insert("devices", { user_id: ada, device_id: "dev-host", label: "host", platform: "linux", is_remote: true, last_seen: NOW, created_at: NOW } as any);
    const ws = `team:${acme}`;
    const priority = (short_id: string, ai_rank: number, fields: Record<string, unknown> = {}) => ctx.db.insert("priorities", {
      user_id: ada, workspace: ws, short_id, title: `Goal ${short_id}`, summary: "", status: "active", refs: [], ai_rank,
      first_seen_at: NOW - 21 * DAY, last_active_at: NOW - DAY, written_at: NOW, created_at: NOW, updated_at: NOW, ...fields,
    });
    const p1 = await priority("pri-1", 1);
    const p2 = await priority("pri-2", 2, { refs: [{ kind: "task", id: "ct-5", by: "pass" }] });
    const adaConv = await ctx.db.insert("conversations", {
      user_id: ada, team_id: acme, agent_type: "claude_code", session_id: "uuid-jx7ada1", short_id: "jx7ada1", title: "Ada's work",
      started_at: NOW, updated_at: NOW, message_count: 3, is_private: false, team_visibility: "full", status: "active", priority_id: p1,
    });
    return { ada, bea, acme, ws, p1, p2, adaConv };
  });
  const get = (id: any): Promise<any> => t.run((ctx: any) => ctx.db.get(id));
  const briefOf = async (conv: Id<"conversations">): Promise<string> =>
    ((await t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), conv)).collect())) as any[])[0]?.content ?? "";
  const sessionOf = async (p: Id<"priorities">): Promise<any> => ((s) => (s ? get(s) : null))((await get(p)).session_id);
  const scheduled = (name: string): Promise<any[]> => t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => j.name.includes(name)));
  /** A conversation of Ada's, as a priority session or anything else. */
  const conv = (short_id: string, fields: Record<string, unknown> = {}) => t.run((ctx: any) => ctx.db.insert("conversations", {
    user_id: ids.ada, team_id: ids.acme, agent_type: "claude_code", session_id: `uuid-${short_id}`, short_id, title: short_id,
    started_at: NOW, updated_at: NOW, message_count: 4, is_private: true, team_visibility: "private", status: "active", ...fields,
  })) as Promise<Id<"conversations">>;
  /** Seat a running session on a priority, as if spawned before. */
  const seat = async (p: Id<"priorities">, short_id: string, fields: Record<string, unknown> = {}) => {
    const c = await conv(short_id, { persistent: true, priority_id: p, priority_set_by: "person", owner_device_id: "dev-host", ...fields });
    await t.run((ctx: any) => ctx.db.patch(p, { session_id: c }));
    return c;
  };
  return { t, ...ids, get, briefOf, sessionOf, scheduled, conv, seat };
}

describe("create starts the session", () => {
  test("a priority created from the CLI starts its session, its brief first; a new one gets no migration message", async () => {
    const w = await world();
    const res = await w.t.mutation(pri.cliCreate, { api_token: ADA, title: "Launch the beta", workspace: "team", team_id: w.acme });
    const p: any = await w.t.run((ctx: any) => ctx.db.query("priorities").filter((q: any) => q.eq(q.field("title"), "Launch the beta")).first());
    expect(p.session_id).toBeDefined();
    const brief = await w.briefOf(p.session_id);
    expect(brief).toContain("Why it was started: Ada created it.");
    expect(brief).not.toContain(MIGRATION);
  });

  test("the listener's create passes its passages, so the brief's short first turn reads them", async () => {
    const w = await world();
    await w.t.run((ctx: any) => doCreate(ctx, w.ada, { workspace: w.ws, title: "Hire a designer", passages: "cl-9:14 Ada: we need a designer by March" }));
    const p: any = await w.t.run((ctx: any) => ctx.db.query("priorities").filter((q: any) => q.eq(q.field("title"), "Hire a designer")).first());
    expect(await w.briefOf(p.session_id)).toContain("Why it was started: the listener started it from a call. The passages it started from:\n\ncl-9:14 Ada: we need a designer by March");
  });

  test("an owner outside the rollout: create starts nothing", async () => {
    const w = await world({ flag: false });
    const before = ((await w.t.run((ctx: any) => ctx.db.query("conversations").collect())) as any[]).length;
    await w.t.mutation(pri.cliCreate, { api_token: ADA, title: "Launch the beta", workspace: "team", team_id: w.acme });
    expect(((await w.t.run((ctx: any) => ctx.db.query("conversations").collect())) as any[]).length).toBe(before);
  });
});

describe("the migration message", () => {
  test("a first session over filed sessions or tasks gets Prompt 2 after its brief, filled; a respawn after a kill does not", async () => {
    const w = await world();
    for (const p of [w.p1, w.p2]) {
      await w.t.run((ctx: any) => ctx.db.patch(p, { status: "set_aside" }));
      await w.t.mutation(pri.cliRestore, { api_token: ADA, short_id: (await w.get(p)).short_id });
      const brief = await w.briefOf((await w.get(p)).session_id);
      expect(brief.indexOf(MIGRATION)).toBeGreaterThan(brief.indexOf("# You are the session for Ada's priority"));
      expect(brief).toContain(`Ada has been working on "Goal ${(await w.get(p)).short_id}" for 3 weeks`);
      expect(brief).not.toMatch(/\{(person|title|age)\}/);
    }
    // Killed, then told: a respawn, with no migration message.
    const first = (await w.get(w.p1)).session_id;
    await w.t.run((ctx: any) => ctx.db.patch(first, { inbox_killed_at: NOW }));
    await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "still on", wake: false, source_kind: "settle" });
    const again = (await w.get(w.p1)).session_id;
    expect(String(again)).not.toBe(String(first));
    const brief = await w.briefOf(again);
    expect(brief).toContain("its earlier session ended");
    expect(brief).not.toContain(MIGRATION);
  });
});

describe("startMigration", () => {
  test("starts only the top active priority, waits for its first settled pin, then the pin starts the next; reruns change nothing", async () => {
    const w = await world();
    await w.t.run(async (ctx: any) => {
      const p3 = await ctx.db.insert("priorities", { user_id: w.ada, workspace: w.ws, short_id: "pri-3", title: "Aside", summary: "", status: "set_aside", refs: [], first_seen_at: NOW, last_active_at: NOW, written_at: NOW, created_at: NOW, updated_at: NOW });
      return p3;
    });
    const dry = await w.t.mutation(ps.startMigration, { userId: w.ada });
    expect(dry).toEqual({ started: "pri-1", waiting_on: null, remaining: 2, dry_run: true });
    expect((await w.get(w.p1)).session_id).toBeUndefined();

    expect(await w.t.mutation(ps.startMigration, { userId: w.ada, apply: true })).toMatchObject({ started: "pri-1", remaining: 1 });
    const s1 = (await w.get(w.p1)).session_id;
    expect(await w.briefOf(s1)).toContain(MIGRATION);
    expect((await w.get(w.p2)).session_id).toBeUndefined();
    // A second run while pri-1's session is on its first turn changes nothing.
    expect(await w.t.mutation(ps.startMigration, { userId: w.ada, apply: true })).toMatchObject({ started: null, waiting_on: "pri-1" });
    // A working pin is mid-turn: still waiting.
    await w.t.run(async (ctx: any) => performSetThreadState(ctx, await ctx.db.get(s1), "researching", "working"));
    expect(await w.scheduled("onPrioritySessionPin")).toEqual([]);
    expect(await w.t.mutation(ps.startMigration, { userId: w.ada, apply: true })).toMatchObject({ started: null, waiting_on: "pri-1" });

    // Its first plan is posted: the turn ends blocked, and the pin schedules the next step.
    await w.t.run(async (ctx: any) => performSetThreadState(ctx, await ctx.db.get(s1), "Plan for pri-1 is up", "blocked"));
    const [job] = await w.scheduled("onPrioritySessionPin");
    expect(job.args[0]).toEqual({ conversation_id: s1 });
    expect(await w.t.mutation(ps.onPrioritySessionPin, job.args[0])).toMatchObject({ started: "pri-2", remaining: 0 });
    expect((await w.get(w.p2)).session_id).toBeDefined();
    // The set-aside one never migrates; with pri-2 on its first turn, nothing more starts.
    expect(await w.t.mutation(ps.startMigration, { userId: w.ada, apply: true })).toMatchObject({ started: null, waiting_on: "pri-2", remaining: 0 });
  });

  test("a session filed under a priority it does not own schedules nothing when it pins", async () => {
    const w = await world();
    await w.t.run(async (ctx: any) => performSetThreadState(ctx, await ctx.db.get(w.adaConv), "done", "done"));
    expect(await w.scheduled("onPrioritySessionPin")).toEqual([]);
  });
});

describe("restore, snooze, set aside and merge", () => {
  test("restore of a set-aside priority wakes its running session; set aside first cancels its armed next looks", async () => {
    const w = await world();
    const s = await w.seat(w.p1, "jx7pri1");
    const look = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", {
      user_id: w.ada, title: "next look", prompt: "review pri-1", status: "scheduled", originating_conversation_id: s, created_at: NOW, updated_at: NOW,
    } as any));
    await w.t.mutation(pri.cliSetAside, { api_token: ADA, short_id: "pri-1" });
    expect((await w.get(look)).status).toBe("cancelled");
    await w.t.mutation(pri.cliRestore, { api_token: ADA, short_id: "pri-1" });
    const pending: any[] = await w.t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), s)).collect());
    expect(pending.map((m) => m.content).join("\n")).toContain("A note on pri-1: Ada restored it: it is active again.");
  });

  test("snooze cancels the next looks; waking it from the snooze wakes the session, spawning one when it has none", async () => {
    const w = await world();
    const s = await w.seat(w.p1, "jx7pri1");
    const look = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", {
      user_id: w.ada, title: "next look", prompt: "review", status: "scheduled", originating_conversation_id: s, created_at: NOW, updated_at: NOW,
    } as any));
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: NOW + DAY });
    expect((await w.get(look)).status).toBe("cancelled");
    // pri-2 has never had a session: snoozed, then woken.
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-2", until: NOW + DAY });
    expect((await w.get(w.p2)).session_id).toBeUndefined();
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-2", until: null });
    const spawned = await w.sessionOf(w.p2);
    expect(spawned.persistent).toBe(true);
    expect(await w.briefOf(spawned._id)).toContain("Why it was started: Ada woke it from its snooze.");
  });

  test("a snooze that runs out wakes its session; a re-snooze or an earlier wake makes the old wake a no-op", async () => {
    const w = await world();
    const s = await w.seat(w.p1, "jx7pri1");
    const told = async () => ((await w.t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), s)).collect())) as any[]).map((m) => m.content).join("\n");
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: NOW + DAY });
    const [first] = await w.scheduled("wakeFromSnooze");
    expect(first.args[0]).toEqual({ priority_id: w.p1, snoozed_until: NOW + DAY });
    expect(first.scheduledTime).toBe(NOW + DAY);
    // Re-snoozed for longer: the first end is no wake.
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: NOW + 2 * DAY });
    expect(await w.t.mutation(ps.wakeFromSnooze, first.args[0])).toEqual({ woke: false });
    expect(await told()).not.toContain("ran out");
    // The second end is.
    expect(await w.t.mutation(ps.wakeFromSnooze, { priority_id: w.p1, snoozed_until: NOW + 2 * DAY })).toEqual({ woke: true });
    expect(await told()).toContain("A note on pri-1: Ada's snooze of it ran out: it is active again.");
    // Woken early by the person: the scheduled end changes nothing.
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: NOW + 3 * DAY });
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: null });
    expect(await w.t.mutation(ps.wakeFromSnooze, { priority_id: w.p1, snoozed_until: NOW + 3 * DAY })).toEqual({ woke: false });
    // A priority with no session, or an owner outside the rollout, schedules no wake.
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-2", until: NOW + DAY });
    expect((await w.scheduled("wakeFromSnooze")).filter((j) => String(j.args[0].priority_id) === String(w.p2))).toEqual([]);
  });

  test("merge tells the survivor's session the absorbed plan body, and kills the absorbed session and its workers", async () => {
    const w = await world();
    const survivor = await w.seat(w.p2, "jx7pri2");
    const absorbed = await w.seat(w.p1, "jx7pri1");
    const worker = await w.conv("jx7wrk1", { parent_conversation_id: absorbed, is_subagent: true });
    await w.t.run(async (ctx: any) => {
      const doc = await ctx.db.insert("docs", { user_id: w.ada, title: "pri-1 plan", content: "Done when ten people use it.", created_at: NOW, updated_at: NOW } as any);
      await ctx.db.insert("plans", { user_id: w.ada, workspace: w.ws, team_id: w.acme, short_id: "pl-7", title: "pri-1", status: "active", source: "agent", doc_id: doc, created_at: NOW, updated_at: NOW } as any);
    });
    await w.t.mutation((api as any).plans.bindSession, { api_token: ADA, short_id: "pl-7", conversation_id: "uuid-jx7pri1" });
    await w.t.mutation(pri.cliMerge, { api_token: ADA, short_id: "pri-1", into: "pri-2" });
    const told: any[] = await w.t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), survivor)).collect());
    expect(told.map((m) => m.content).join("\n")).toContain("Done when ten people use it.");
    expect((await w.get(absorbed)).inbox_killed_at).toBeDefined();
    expect((await w.get(worker)).inbox_dismissed_at).toBeDefined();
  });
});

describe("focus, delete and the stash and kill guard", () => {
  test("a priority session is never held by the top-priorities focus; the same priority's other session is", async () => {
    const w = await world();
    const s = await w.seat(w.p2, "jx7pri2");
    const other = await w.conv("jx7oth1", { priority_id: w.p2 });
    const user = { _id: w.ada, priority_focus: [{ workspace: w.ws, top: 1 }] } as any;
    const verdict = (c: Id<"conversations">) => w.t.run(async (ctx: any) => focusExplain(ctx, user, await ctx.db.get(c)));
    expect(await verdict(s)).toMatchObject({ held: false, reason: "priority_session" });
    expect(await verdict(other)).toMatchObject({ held: true, reason: "out_of_top" });
  });

  test("its person may delete it, though it is persistent; a persistent session that is no priority's is still refused", async () => {
    const w = await world();
    const s = await w.seat(w.p1, "jx7pri1");
    // It bound its spine plan while it ran.
    await w.t.run((ctx: any) => ctx.db.insert("plans", { user_id: w.ada, workspace: w.ws, team_id: w.acme, short_id: "pl-3", title: "pri-1", status: "active", source: "agent", created_at: NOW, updated_at: NOW } as any));
    await w.t.mutation((api as any).plans.bindSession, { api_token: ADA, short_id: "pl-3", conversation_id: "uuid-jx7pri1" });
    const look = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", {
      user_id: w.ada, title: "next look", prompt: "review pri-1", status: "scheduled", originating_conversation_id: s, created_at: NOW, updated_at: NOW,
    } as any));
    await w.t.run((ctx: any) => deleteSessionAsOwner(ctx, w.ada, s));
    expect(await w.get(s)).toBeNull();
    // Its armed next looks die with it: a kill spares a persistent session's, a delete does not.
    expect((await w.get(look)).status).toBe("cancelled");
    // Its priority lets it go, and the next note respawns one, as a respawn (no migration message).
    expect((await w.get(w.p1)).session_id).toBeUndefined();
    await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "still on", wake: false, source_kind: "settle" });
    const again = await w.sessionOf(w.p1);
    const brief = await w.briefOf(again._id);
    expect(brief).toContain("its earlier session ended");
    expect(brief).not.toContain(MIGRATION);
    const standing = await w.conv("jx7std1", { persistent: true });
    await expect(w.t.run((ctx: any) => deleteSessionAsOwner(ctx, w.ada, standing))).rejects.toThrow("standing session cannot be deleted");
  });

  test("it cannot stash or kill a session that is working, dormant or waiting on the person; done ones and its own workers it may", async () => {
    const w = await world();
    const me = await w.seat(w.p1, "jx7pri1");
    const at = NOW - 60_000;
    // Settled ten minutes ago.
    const parked = Date.now() - 10 * 60_000;
    const working = await w.conv("jx7wkg1");
    await w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { user_id: w.ada, session_id: "uuid-jx7wkg1", conversation_id: working, agent_status: "working", agent_status_updated_at: Date.now() - 5_000, last_heartbeat: Date.now() - 1_000, pid: 1, started_at: 1 } as any));
    // Parked on a standing trigger.
    const dormant = await w.conv("jx7drm1", { updated_at: parked, last_message_role: "assistant", thread_state_status: "dormant", thread_state_at: parked, armed_trigger_kind: "standing" });
    await w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { user_id: w.ada, session_id: "uuid-jx7drm1", conversation_id: dormant, agent_status: "dormant", agent_status_updated_at: parked, last_heartbeat: Date.now() - 1_000, pid: 2, started_at: 1 } as any));
    const asking = await w.conv("jx7ask1", { updated_at: parked, last_message_role: "assistant", thread_state_status: "blocked", thread_state_at: parked });
    const done = await w.conv("jx7don1", { updated_at: parked, last_message_role: "assistant", thread_state_status: "done", thread_state_at: parked });
    const worker = await w.conv("jx7wrk1", { parent_conversation_id: me, is_subagent: true, thread_state_status: "blocked", thread_state_at: at, last_turn_at: at - 1_000 });
    const hide = (session: string, action: "dismiss" | "kill", from_session = "uuid-jx7pri1") =>
      w.t.mutation((api as any).conversations.cliSetSessionVisibility, { api_token: ADA, session, action, from_session });
    for (const [s, why] of [["jx7wkg1", "working"], ["jx7drm1", "dormant"], ["jx7ask1", "waiting on its person"]] as const) {
      for (const action of ["dismiss", "kill"] as const) await expect(hide(s, action)).rejects.toThrow(`pri-1's session cannot ${action === "kill" ? "kill" : "stash"} ${s}: it is ${why}`);
    }
    for (const c of [working, dormant, asking]) expect((await w.get(c)).inbox_stashed_at ?? (await w.get(c)).inbox_dismissed_at).toBeUndefined();
    await hide("jx7don1", "dismiss");
    expect((await w.get(done)).inbox_stashed_at).toBeDefined();
    await hide("jx7wrk1", "kill");
    expect((await w.get(worker)).inbox_dismissed_at).toBeDefined();
    // The same stash from Ada's own session, which is no priority's: allowed.
    await hide("jx7ask1", "dismiss", "uuid-jx7ada1");
    expect((await w.get(asking)).inbox_stashed_at).toBeDefined();
  });
});

describe("ct-110184 review fixes", () => {
  test("every write verb from the priority's own session bumps its written_at; the same verb from another session does not", async () => {
    const w = await world();
    await w.seat(w.p1, "jx7pri1");
    const writtenAt = async () => (await w.get(w.p1)).written_at;
    const verbs: Array<[string, Record<string, unknown>]> = [
      ["cliMove", { short_id: "pri-1", to: 2 }],
      ["cliCorrect", { short_id: "pri-1", text: "it is about the beta" }],
      ["cliSnooze", { short_id: "pri-1", until: Date.now() + DAY }],
      ["cliSnooze", { short_id: "pri-1", until: null }],
      ["cliSetAside", { short_id: "pri-1" }],
      ["cliRestore", { short_id: "pri-1" }],
      ["cliClose", { short_id: "pri-1" }],
    ];
    for (const [fn, args] of verbs) {
      // From Ada's other session: no bump.
      await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 1 }));
      const other = await w.t.mutation(pri[fn], { api_token: ADA, ...args, conversation_id: "uuid-jx7ada1" });
      expect(other?.error).toBeUndefined();
      expect(await writtenAt()).toBe(1);
      // Undo the write so the own session's same verb is a write again.
      if (fn === "cliSnooze" && args.until !== null) await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: null });
      if (fn === "cliSnooze" && args.until === null) await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: Date.now() + DAY });
      if (fn === "cliSetAside" || fn === "cliClose") await w.t.mutation(pri.cliRestore, { api_token: ADA, short_id: "pri-1" });
      if (fn === "cliRestore") await w.t.mutation(pri.cliSetAside, { api_token: ADA, short_id: "pri-1" });
      await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 1 }));
      const own = await w.t.mutation(pri[fn], { api_token: ADA, ...args, conversation_id: "uuid-jx7pri1" });
      expect(own?.error).toBeUndefined();
      expect(await writtenAt()).toBeGreaterThan(1);
    }
    // A merge from the absorbed priority's own session bumps it; from no session, nothing.
    await w.t.mutation(pri.cliRestore, { api_token: ADA, short_id: "pri-1" });
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 1 }));
    await w.t.mutation(pri.cliMerge, { api_token: ADA, short_id: "pri-1", into: "pri-2", conversation_id: "uuid-jx7pri1" });
    expect(await writtenAt()).toBeGreaterThan(1);
  });

  test("the priority's own session binding a plan makes it the spine (plan_id); a link, or another session's bind, does not", async () => {
    const w = await world();
    await w.seat(w.p1, "jx7pri1");
    const plan = (short_id: string) => w.t.run((ctx: any) => ctx.db.insert("plans", { user_id: w.ada, workspace: w.ws, team_id: w.acme, short_id, title: short_id, status: "active", source: "agent", created_at: NOW, updated_at: NOW } as any));
    const serving = await plan("pl-2");
    const spine = await plan("pl-3");
    await w.t.mutation(pri.cliLink, { api_token: ADA, short_id: "pri-1", ref: "pl-2", conversation_id: "uuid-jx7pri1" });
    expect((await w.get(w.p1)).plan_id).toBeUndefined();
    await w.t.mutation((api as any).plans.bindSession, { api_token: ADA, short_id: "pl-2", conversation_id: "uuid-jx7ada1" });
    expect((await w.get(w.p1)).plan_id).toBeUndefined();
    await w.t.mutation((api as any).plans.bindSession, { api_token: ADA, short_id: "pl-3", conversation_id: "uuid-jx7pri1" });
    expect(String((await w.get(w.p1)).plan_id)).toBe(String(spine));
    expect(serving).toBeDefined();
  });

  test("binding refuses a plan of another workspace from the priority's own session, and a team plan from a private session that is no priority's", async () => {
    const w = await world();
    await w.seat(w.p1, "jx7pri1");
    await w.t.run(async (ctx: any) => {
      const beta = await ctx.db.insert("teams", { name: "Beta", created_at: NOW });
      await ctx.db.insert("team_memberships", { user_id: w.ada, team_id: beta, role: "member", joined_at: 1 });
      await ctx.db.insert("plans", { user_id: w.ada, workspace: `team:${beta}`, team_id: beta, short_id: "pl-7", title: "Beta's", status: "active", source: "agent", created_at: NOW, updated_at: NOW } as any);
      // A team plan from before the stored workspace key: its team decides.
      await ctx.db.insert("plans", { user_id: w.ada, team_id: w.acme, short_id: "pl-8", title: "Acme's", status: "active", source: "agent", created_at: NOW, updated_at: NOW } as any);
    });
    await w.conv("jx7priv");
    const bind = (short_id: string, session: string) => w.t.mutation((api as any).plans.bindSession, { api_token: ADA, short_id, conversation_id: `uuid-${session}` });
    await expect(bind("pl-7", "jx7pri1")).rejects.toThrow(/another workspace/);
    await expect(bind("pl-8", "jx7priv")).rejects.toThrow(/another workspace/);
    expect((await w.get(w.p1)).plan_id).toBeUndefined();
  });

  test("a server wake skips a priority that is asleep, set aside or done: the note is written, nothing is delivered", async () => {
    for (const patch of [{ snoozed_until: NOW + DAY }, { status: "set_aside" }, { status: "done", done_at: NOW }]) {
      const w = await world();
      const s = await w.seat(w.p1, "jx7pri1");
      await w.t.run((ctx: any) => ctx.db.patch(w.p1, patch));
      const res = await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "Its critical path is complete.", wake: true, source_kind: "settle" });
      expect(res).toMatchObject({ delivered: false, session: { state: "running" } });
      const notes: any[] = await w.t.run((ctx: any) => ctx.db.query("priority_notes").collect());
      expect(notes).toHaveLength(1);
      expect(((await w.t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), s)).collect())) as any[])).toEqual([]);
    }
  });

  test("a snooze's end wakes once: two ends at the same time, or an unsnooze after it ran out, wake nothing more", async () => {
    const w = await world();
    const s = await w.seat(w.p1, "jx7pri1");
    const wakes = async () => ((await w.t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), s)).collect())) as any[]).filter((m) => m.content.includes("ran out") || m.content.includes("woke it")).length;
    const until = Date.now() + DAY;
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until });
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until });
    // The end comes: the snooze is over in the row too.
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { snoozed_until: until }));
    expect(await w.t.mutation(ps.wakeFromSnooze, { priority_id: w.p1, snoozed_until: until })).toEqual({ woke: true });
    expect((await w.get(w.p1)).snoozed_until).toBeUndefined();
    expect(await w.t.mutation(ps.wakeFromSnooze, { priority_id: w.p1, snoozed_until: until })).toEqual({ woke: false });
    expect(await wakes()).toBe(1);
    // A snooze that ran out with no end fired yet (the row still says it): the person's unsnooze wakes nothing.
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { snoozed_until: Date.now() - 1_000 }));
    await w.t.mutation(pri.cliSnooze, { api_token: ADA, short_id: "pri-1", until: null });
    expect(await wakes()).toBe(1);
  });
});
