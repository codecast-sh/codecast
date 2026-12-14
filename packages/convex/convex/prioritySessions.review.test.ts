// The change-flow review of priority sessions (ct-110815): a killed session
// keeps nothing armed beside its replacement, the spend cap holds new
// sessions, the migration chain runs only during a migration, adopt refuses
// another priority's session. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { killConversation } from "./conversations";
import { deleteSessionAsOwner } from "./sessionDelete";
import { insertPriorityNote } from "./lib/priorityNotes";
import { sessionFieldsFor } from "./prioritySessions";
import { doCreate } from "./priorityCreate";
import { ADA, DAY, NOW, pri, ps, world } from "./prioritySessions.lifecycle.testkit";

setDefaultTimeout(60_000);

type W = Awaited<ReturnType<typeof world>>;

const queued = async (w: W, conv: any, statuses = ["pending", "held"]): Promise<any[]> =>
  ((await w.t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), conv)).collect())) as any[])
    .filter((m) => statuses.includes(m.status));

const armLook = (w: W, conv: any) => w.t.run((ctx: any) => ctx.db.insert("agent_tasks", {
  user_id: w.ada, title: "next look", prompt: "review", status: "scheduled", originating_conversation_id: conv, created_at: NOW, updated_at: NOW,
} as any));

const queueWake = (w: W, conv: any, status = "pending") => w.t.run((ctx: any) => ctx.db.insert("pending_messages", {
  conversation_id: conv, from_user_id: w.ada, owner_user_id: w.ada, content: "a wake", status, created_at: NOW, retry_count: 0,
} as any));

describe("a killed priority session", () => {
  test("killConversation retires its armed next looks and its queue, so its replacement runs alone", async () => {
    const w = await world();
    const a = await w.seat(w.p1, "jx7pri1");
    const look = await armLook(w, a);
    await queueWake(w, a);
    await queueWake(w, a, "held");
    await w.t.run((ctx: any) => killConversation(ctx, w.ada, { conversation_id: a, mark_completed: true }));
    expect((await w.get(a)).inbox_killed_at).toBeDefined();
    expect(["scheduled", "running", "paused"]).not.toContain((await w.get(look)).status);
    expect(await queued(w, a)).toEqual([]);
    // The next note starts its replacement; A is no longer the priority's session.
    await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "still on", wake: false, source_kind: "settle" });
    const b = (await w.get(w.p1)).session_id;
    expect(String(b)).not.toBe(String(a));
  });

  test("a persistent session that is no priority's still sleeps on a kill: its schedules and queue stay", async () => {
    const w = await world();
    const anchor = await w.conv("jx7anc1", { persistent: true });
    const look = await armLook(w, anchor);
    await queueWake(w, anchor);
    await w.t.run((ctx: any) => killConversation(ctx, w.ada, { conversation_id: anchor, mark_completed: true }));
    expect((await w.get(look)).status).toBe("scheduled");
    expect(await queued(w, anchor)).toHaveLength(1);
  });

  test("the web's kill gesture (applyHideTransition) retires it the same way", async () => {
    const w = await world();
    const a = await w.seat(w.p1, "jx7pri1");
    const look = await armLook(w, a);
    await queueWake(w, a);
    await w.t.mutation((api as any).conversations.cliSetSessionVisibility, { api_token: ADA, session: "jx7pri1", action: "kill" });
    expect(["scheduled", "running", "paused"]).not.toContain((await w.get(look)).status);
    expect(await queued(w, a)).toEqual([]);
  });

  test("a merge cancels the absorbed session's queue", async () => {
    const w = await world();
    await w.seat(w.p2, "jx7pri2");
    const absorbed = await w.seat(w.p1, "jx7pri1");
    await queueWake(w, absorbed);
    await w.t.mutation(pri.cliMerge, { api_token: ADA, short_id: "pri-1", into: "pri-2" });
    expect(await queued(w, absorbed)).toEqual([]);
  });

  test("a replaced session writes to the priority as any session of its owner, never as its own", async () => {
    const w = await world();
    const a = await w.seat(w.p1, "jx7pri1");
    await w.t.run((ctx: any) => killConversation(ctx, w.ada, { conversation_id: a, mark_completed: true }));
    await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "still on", wake: false, source_kind: "settle" });
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 1 }));
    expect(await w.t.mutation(pri.cliNotesSeen, { api_token: ADA, short_id: "pri-1", seen_at: Date.now(), conversation_id: "uuid-jx7pri1" })).toMatchObject({ marked: false });
    await w.t.mutation(pri.cliSet, { api_token: ADA, short_id: "pri-1", done_when: "ten users", conversation_id: "uuid-jx7pri1" });
    expect((await w.get(w.p1)).written_at).toBe(1);
  });
});

/** Ada's priority sessions spent $120 today (UTC: she has no timezone), past the $20 cap. */
const overCap = (w: W) => w.t.run((ctx: any) => ctx.db.insert("user_usage_daily", {
  user_id: w.ada, day_start: Math.floor(Date.now() / DAY) * DAY, token_hours: [], spend_hours: Array(24).fill(5), priority_spend_hours: Array(24).fill(5), updated_at: Date.now(),
}));
const clearCap = (w: W) => w.t.run(async (ctx: any) => { for (const r of await ctx.db.query("user_usage_daily").collect()) await ctx.db.delete(r._id); });

describe("the spend cap holds new sessions", () => {
  test("a note over the cap writes the note, starts no session, and schedules the start for the owner's next day, once", async () => {
    const w = await world();
    await overCap(w);
    const res = await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "still on", wake: true, source_kind: "settle" });
    const dayEnd = Math.floor(Date.now() / DAY) * DAY + DAY;
    expect(res.session).toEqual({ state: "held", until: dayEnd });
    expect((await w.get(w.p1)).session_id).toBeUndefined();
    expect(((await w.t.run((ctx: any) => ctx.db.query("priority_notes").collect())) as any[]).map((n) => n.text)).toEqual(["still on"]);
    const [held] = await w.scheduled("spawnCapHeld");
    expect(held.scheduledTime).toBe(dayEnd);
    // A second note the same day schedules another start; the first to run starts the session and the other finds it running.
    await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "and this", wake: false, source_kind: "settle" });
    await clearCap(w);
    expect(await w.t.mutation(ps.spawnCapHeld, held.args[0])).toBe("spawned");
    const first = (await w.get(w.p1)).session_id;
    expect(await w.t.mutation(ps.spawnCapHeld, held.args[0])).toBe("running");
    expect(String((await w.get(w.p1)).session_id)).toBe(String(first));
  });

  test("the start comes back held while the cap still holds", async () => {
    const w = await world();
    await overCap(w);
    await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "still on", wake: false, source_kind: "settle" });
    const [held] = await w.scheduled("spawnCapHeld");
    expect(await w.t.mutation(ps.spawnCapHeld, held.args[0])).toBe("held");
    expect((await w.get(w.p1)).session_id).toBeUndefined();
  });

  test("a priority its owner creates by hand over the cap is held too: the cap is their own limit", async () => {
    const w = await world();
    await overCap(w);
    await w.t.mutation(pri.cliCreate, { api_token: ADA, title: "Launch the beta", workspace: "team", team_id: w.acme });
    const p: any = await w.t.run((ctx: any) => ctx.db.query("priorities").filter((q: any) => q.eq(q.field("title"), "Launch the beta")).first());
    expect(p.session_id).toBeUndefined();
    const held = await w.scheduled("spawnCapHeld");
    expect(held.map((j) => String(j.args[0].priority_id))).toEqual([String(p._id)]);
    // Started at the next day with the brief it would have had.
    await clearCap(w);
    await w.t.mutation(ps.spawnCapHeld, held[0].args[0]);
    expect(await w.briefOf((await w.get(p._id)).session_id)).toContain("Why it was started: Ada created it.");
  });
});

describe("the migration chain runs only during a migration", () => {
  test("a pin with no migration under way starts nothing; once none is left the migration ends and later pins start nothing", async () => {
    const w = await world();
    const s1 = await w.seat(w.p1, "jx7pri1", { thread_state_status: "dormant" });
    // No migration started: pri-2 has no session, and pri-1's pin leaves it so.
    expect(await w.t.mutation(ps.onPrioritySessionPin, { conversation_id: s1 })).toBeNull();
    expect((await w.get(w.p2)).session_id).toBeUndefined();
    // A migration: pri-2 starts, then its pin finds none left and ends it.
    await w.t.mutation(ps.startMigration, { userId: w.ada, apply: true });
    const s2 = (await w.get(w.p2)).session_id;
    expect(s2).toBeDefined();
    expect((await w.get(w.ada)).priority_migration_at).toBeDefined();
    await w.t.run((ctx: any) => ctx.db.patch(s2, { thread_state_status: "blocked" }));
    expect(await w.t.mutation(ps.onPrioritySessionPin, { conversation_id: s2 })).toMatchObject({ started: null, remaining: 0 });
    expect((await w.get(w.ada)).priority_migration_at).toBeUndefined();
    // A new priority with no session later: a pin starts nothing for it.
    const p3 = await w.t.run((ctx: any) => ctx.db.insert("priorities", { user_id: w.ada, workspace: w.ws, short_id: "pri-3", title: "New", summary: "", status: "active", refs: [], ai_rank: 3, first_seen_at: NOW, last_active_at: NOW, written_at: NOW, created_at: NOW, updated_at: NOW }));
    expect(await w.t.mutation(ps.onPrioritySessionPin, { conversation_id: s2 })).toBeNull();
    expect((await w.get(p3)).session_id).toBeUndefined();
  });

  test("a migration never restarts a priority whose session its person deleted; its next note does", async () => {
    const w = await world();
    const s1 = await w.seat(w.p1, "jx7pri1", { thread_state_status: "dormant" });
    await w.t.run((ctx: any) => deleteSessionAsOwner(ctx, w.ada, s1));
    expect((await w.get(w.p1)).session_deleted_at).toBeDefined();
    expect(await w.t.mutation(ps.startMigration, { userId: w.ada, apply: true })).toMatchObject({ started: "pri-2" });
    expect((await w.get(w.p1)).session_id).toBeUndefined();
    await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "back on", wake: false, source_kind: "settle" });
    expect((await w.get(w.p1)).session_id).toBeDefined();
    expect((await w.get(w.p1)).session_deleted_at).toBeUndefined();
  });
});

describe("an ordinary session delete", () => {
  test("takes the notes the session told a priority, as a regulated delete does", async () => {
    const w = await world();
    const note = await w.t.run((ctx: any) => insertPriorityNote(ctx, { priority_id: w.p1, text: "done means beta out", wake: false, source: { kind: "session", conversation_id: w.adaConv } }));
    await w.t.run((ctx: any) => deleteSessionAsOwner(ctx, w.ada, w.adaConv));
    await w.t.mutation((internal as any).sessionDelete.purgeConversationRows, { conversation_id: String(w.adaConv) });
    expect(await w.get(note)).toBeNull();
  });
});

describe("adoptPrioritySession", () => {
  const adopt = (w: W, conversation: string) => w.t.mutation(ps.adoptPrioritySession, { priority: "pri-1", conversation, apply: true });

  test("an adopted session is locked as a spawned one is: persistent and private to its owner", async () => {
    const w = await world();
    expect((await w.get(w.adaConv)).team_visibility).toBe("full");
    expect(await adopt(w, "jx7ada1")).toMatchObject({ adopted: true });
    expect(await w.get(w.adaConv)).toMatchObject({ persistent: true, is_private: true, team_visibility: "private" });
  });

  test("refuses a session that is already another priority's own", async () => {
    const w = await world();
    const other = await w.seat(w.p2, "jx7pri2");
    expect((await adopt(w, "jx7pri2")).error).toContain("is pri-2's own session");
    expect((await w.get(w.p1)).session_id).toBeUndefined();
    expect(String((await w.get(w.p2)).session_id)).toBe(String(other));
  });
});

describe("show's unread notes", () => {
  test("past 50 unread, show lists the oldest 50 and says how many more wait", async () => {
    const w = await world();
    await w.seat(w.p1, "jx7pri1");
    const out: any = await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 52; i++) await insertPriorityNote(ctx, { priority_id: w.p1, text: `note ${i}`, wake: false, source: { kind: "settle" }, now: NOW + i });
      return sessionFieldsFor(ctx, await ctx.db.get(w.p1), Date.now());
    });
    expect(out.notes_since).toHaveLength(50);
    expect(out.notes_since[0].text).toBe("note 0");
    expect(out.notes_more).toBe(2);
  });

  test("a cap falling inside notes told at one time shows the whole group, so marking them read skips none", async () => {
    const w = await world();
    await w.seat(w.p1, "jx7pri1");
    const out: any = await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 48; i++) await insertPriorityNote(ctx, { priority_id: w.p1, text: `note ${i}`, wake: false, source: { kind: "settle" }, now: NOW + i });
      for (let i = 0; i < 4; i++) await insertPriorityNote(ctx, { priority_id: w.p1, text: `told together ${i}`, wake: false, source: { kind: "settle" }, now: NOW + 100 });
      await insertPriorityNote(ctx, { priority_id: w.p1, text: "later", wake: false, source: { kind: "settle" }, now: NOW + 200 });
      return sessionFieldsFor(ctx, await ctx.db.get(w.p1), Date.now());
    });
    expect(out.notes_since).toHaveLength(52);
    expect(out.notes_since.filter((n: any) => n.text.startsWith("told together"))).toHaveLength(4);
    expect(out.notes_more).toBe(1);
  });
});

describe("a teammate's create --owner", () => {
  test("starts the owner's session with the short first turn: the brief says a teammate created it, which the prompt reads as ask first", async () => {
    const w = await world();
    await w.t.run((ctx: any) => ctx.db.patch(w.ada, { github_username: "ada" }));
    const res: any = await w.t.run((ctx: any) => doCreate(ctx, w.bea, { workspace: w.ws, title: "Hire a designer", owner: "@ada" }));
    expect(res.error).toBeUndefined();
    const p: any = await w.t.run((ctx: any) => ctx.db.query("priorities").filter((q: any) => q.eq(q.field("title"), "Hire a designer")).first());
    const brief = await w.briefOf(p.session_id);
    expect(brief).toContain("Why it was started: Bea created it for them, so it is theirs to take on or set aside.");
    expect(brief).toContain("or by someone other than Ada (the line above says so), your first turn is short.");
  });

  test("the teammate's typed line stays out of the owner's brief", async () => {
    const w = await world();
    await w.t.run((ctx: any) => ctx.db.patch(w.ada, { github_username: "ada" }));
    const origin = 'Bea created it from session jx7bea1, after typing: "private words of Bea".';
    await w.t.run((ctx: any) => doCreate(ctx, w.bea, { workspace: w.ws, title: "Hire a designer", owner: "@ada", origin }));
    const p: any = await w.t.run((ctx: any) => ctx.db.query("priorities").filter((q: any) => q.eq(q.field("title"), "Hire a designer")).first());
    const brief = await w.briefOf(p.session_id);
    expect(brief).toContain("Why it was started: Bea created it for them, so it is theirs to take on or set aside.");
    expect(brief).not.toContain("private words of Bea");
    expect(brief).not.toContain("jx7bea1");
  });
});

describe("the stash and kill guard", () => {
  test("holds for a worker nested under a priority's own session, at any depth; its own workers it may still kill", async () => {
    const w = await world();
    const me = await w.seat(w.p1, "jx7pri1");
    const worker = await w.conv("jx7wrk1", { parent_conversation_id: me, is_subagent: true });
    await w.conv("jx7wrk2", { parent_conversation_id: worker, is_subagent: true });
    const parked = Date.now() - 10 * 60_000;
    const asking = await w.conv("jx7ask1", { updated_at: parked, last_message_role: "assistant", thread_state_status: "blocked", thread_state_at: parked });
    const hide = (session: string, from_session: string) =>
      w.t.mutation((api as any).conversations.cliSetSessionVisibility, { api_token: ADA, session, action: "kill", from_session });
    for (const from of ["uuid-jx7wrk1", "uuid-jx7wrk2"]) {
      await expect(hide("jx7ask1", from)).rejects.toThrow("pri-1's session's worker cannot kill jx7ask1: it is waiting on its person");
    }
    expect((await w.get(asking)).inbox_dismissed_at).toBeUndefined();
    await hide("jx7wrk2", "uuid-jx7wrk1");
    expect((await w.get(await w.t.run(async (ctx: any) => (await ctx.db.query("conversations").filter((q: any) => q.eq(q.field("short_id"), "jx7wrk2")).first())._id))).inbox_dismissed_at).toBeDefined();
  });

  test("says nothing of a session in another team: the answer is the ordinary not-found", async () => {
    const w = await world();
    await w.seat(w.p1, "jx7pri1");
    const parked = Date.now() - 10 * 60_000;
    await w.t.run(async (ctx: any) => {
      const cy = await ctx.db.insert("users", { name: "Cy" });
      const other = await ctx.db.insert("teams", { name: "Other", created_at: NOW });
      await ctx.db.insert("team_memberships", { user_id: cy, team_id: other, role: "member", joined_at: 1 });
      await ctx.db.insert("conversations", {
        user_id: cy, team_id: other, agent_type: "claude_code", session_id: "uuid-jx7far1", short_id: "jx7far1", title: "far", started_at: parked, updated_at: parked,
        message_count: 3, status: "active", is_private: false, team_visibility: "full", last_message_role: "assistant", thread_state_status: "blocked", thread_state_at: parked,
      });
    });
    await expect(w.t.mutation((api as any).conversations.cliSetSessionVisibility, { api_token: ADA, session: "jx7far1", action: "kill", from_session: "uuid-jx7pri1" }))
      .rejects.toThrow('No session found for "jx7far1"');
  });
});

describe("every write by a priority's own session bumps written_at", () => {
  const stampedBy = async (w: W, write: (from: string) => Promise<unknown>) => {
    const at = async () => (await w.get(w.p1)).written_at;
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 1 }));
    await write("uuid-jx7ada1");
    const other = await at();
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 1 }));
    await write("uuid-jx7pri1");
    return { other, own: await at() };
  };

  test("task create --under it", async () => {
    const w = await world();
    await w.seat(w.p1, "jx7pri1");
    const res = await stampedBy(w, (from) => w.t.mutation((api as any).tasks.create, { api_token: ADA, title: `Draw frames ${from}`, under_priority: "pri-1", conversation_id: from, workspace: "team", team_id: w.acme }));
    expect(res.other).toBe(1);
    expect(res.own).toBeGreaterThan(1);
  });

  test("plan bind of its spine", async () => {
    const w = await world();
    await w.seat(w.p1, "jx7pri1");
    await w.t.run((ctx: any) => ctx.db.insert("plans", { user_id: w.ada, workspace: w.ws, team_id: w.acme, short_id: "pl-3", title: "pri-1", status: "active", source: "agent", created_at: NOW, updated_at: NOW } as any));
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 1 }));
    await w.t.mutation((api as any).plans.bindSession, { api_token: ADA, short_id: "pl-3", conversation_id: "uuid-jx7pri1" });
    expect((await w.get(w.p1)).written_at).toBeGreaterThan(1);
  });

  test("a session move out of its own priority", async () => {
    const w = await world();
    await w.seat(w.p1, "jx7pri1");
    // Ada's jx7ada1 sits under pri-1: pri-1's own session moves it to pri-2.
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 1 }));
    const res = await w.t.mutation(pri.cliMoveSession, { api_token: ADA, session: "jx7ada1", short_id: "pri-2", conversation_id: "uuid-jx7pri1" });
    expect(res.error).toBeUndefined();
    expect((await w.get(w.p1)).written_at).toBeGreaterThan(1);
  });
});
