// The change-flow review of priority sessions (ct-110815): a killed or closed
// orchestrator keeps nothing armed and stays closed, adopt refuses another
// priority's session. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { killConversation } from "./conversations";
import { deleteSessionAsOwner } from "./sessionDelete";
import { insertPriorityNote } from "./lib/priorityNotes";
import { sessionFieldsFor } from "./prioritySessions";
import { sessionRun } from "./lib/prioritySessionGate";
import { applyHideTransition } from "./cleanup";
import { enqueuePendingMessage } from "./pendingMessages";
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
  test("killConversation retires its armed next looks and its queue, and a note after it starts and wakes nothing", async () => {
    const w = await world();
    const a = await w.seat(w.p1, "jx7pri1");
    const look = await armLook(w, a);
    await queueWake(w, a);
    await queueWake(w, a, "held");
    await w.t.run((ctx: any) => killConversation(ctx, w.ada, { conversation_id: a, mark_completed: true }));
    expect((await w.get(a)).inbox_killed_at).toBeDefined();
    expect(["scheduled", "running", "paused"]).not.toContain((await w.get(look)).status);
    expect(await queued(w, a)).toEqual([]);
    const before = await w.started();
    for (const wake of [false, true]) await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "still on", wake, source_kind: "settle" });
    expect(String((await w.get(w.p1)).session_id)).toBe(String(a));
    expect(await queued(w, a)).toEqual([]);
    expect(await w.started()).toEqual(before);
    expect(await w.notes(w.p1)).toHaveLength(2);
  });

  for (const busy of [false, true]) test(`Close${busy ? " mid-turn" : ""} takes its next looks and queued notes too, a note after it wakes nothing, and its owner writing in it brings it back`, async () => {
    const w = await world();
    const a = await w.seat(w.p1, "jx7pri1");
    const look = await armLook(w, a);
    const ada = w.t.withIdentity({ subject: `${w.ada}|s` });
    // Queued while its host was away: two machine messages, and one Ada wrote.
    await queueWake(w, a);
    await queueWake(w, a, "held");
    const hers = await queueWake(w, a);
    await w.t.run((ctx: any) => ctx.db.patch(hers, { content: "one more thing", human: true }));
    const at = Date.now();
    const close = busy ? { inbox_stashed_at: at, inbox_closed_at: at, inbox_stash_hidden: true } : { inbox_dismissed_at: at, inbox_closed_at: at };
    await w.t.run(async (ctx: any) => { const doc = await ctx.db.get(a); await ctx.db.patch(a, close); await applyHideTransition(ctx, doc, close, { close: true, forceKill: true }); });
    expect(["scheduled", "running", "paused"]).not.toContain((await w.get(look)).status);
    await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "it shipped", wake: true, source_kind: "listener" });
    expect((await queued(w, a)).map((m) => m.content)).toEqual(["one more thing"]);
    expect(await w.t.run(async (ctx: any) => sessionRun(ctx, await ctx.db.get(w.p1)))).toBe(false);
    expect((await w.t.query(pri.cliShow, { api_token: ADA, short_id: "pri-1" })).priority_session).toEqual({ short_id: "jx7pri1", state: "closed", host_offline: false });
    await ada.mutation((api as any).dispatch.dispatch, { action: "sendMessage", args: [String(a), "Where are we?", [], "m1"] });
    expect(await w.t.run(async (ctx: any) => sessionRun(ctx, await ctx.db.get(w.p1)))).toBe(true);
    // A Close that ended it is undone by her words, and it reads that its next look is armed again (lib/closedTriggers.ts).
    expect((await queued(w, a)).map((m) => m.content)).toEqual(["one more thing", expect.stringContaining('"next look", next '), "Where are we?"]);
    expect((await w.get(look)).status).toBe("scheduled");
    expect((await w.get(a)).stop_record).toBeUndefined();
  });

  /** The web's Close on a session in flight: the server sets it aside instead of stopping it. */
  async function closedMidTurn() {
    const w = await world();
    const a = await w.seat(w.p1, "jx7pri1");
    const look = await armLook(w, a);
    const ada = w.t.withIdentity({ subject: `${w.ada}|s` });
    await w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { user_id: w.ada, session_id: "uuid-jx7pri1", pid: 1, conversation_id: a, agent_status: "working", agent_status_updated_at: Date.now(), last_heartbeat: Date.now(), started_at: Date.now() } as any));
    const at = Date.now();
    const patch = (fields: Record<string, unknown>, action = "patchConversation") => ada.mutation((api as any).dispatch.dispatch, { action, args: [String(a)], patches: { conversations: { [String(a)]: fields } } });
    await patch({ inbox_dismissed_at: at, inbox_closed_at: at }, "closeSession");
    expect(await w.get(a)).toMatchObject({ inbox_stashed_at: at, inbox_stash_hidden: true, stop_record: { user_id: w.ada } });
    expect((await w.get(a)).inbox_dismissed_at).toBeUndefined();
    expect((await w.get(look)).status).toBe("completed");
    return { w, a, look, patch };
  }

  test("closed mid-turn, a machine's message arms nothing and says nothing; the owner's words still do both", async () => {
    const { w, a, look } = await closedMidTurn();
    const send = (content: string, fields = {}) => w.t.run(async (ctx: any) => { await enqueuePendingMessage(ctx, await ctx.db.get(a), w.ada, { content, ...fields }); });
    const report = '<session-message from="jx7aaaa">report</session-message>';
    await send(report);
    await send("a firing", { origin: "scheduler" });
    expect((await w.get(look)).status).toBe("completed");
    expect((await queued(w, a)).map((m) => m.content)).toEqual([report, "a firing"]);
    await send("carry on", { human: true });
    expect((await w.get(look)).status).toBe("scheduled");
    expect((await queued(w, a)).filter((m) => m.content.includes('"next look"'))).toHaveLength(1);
  });

  test("closed mid-turn, undoing the close arms its next look again", async () => {
    const { w, a, look, patch } = await closedMidTurn();
    await patch({ inbox_dismissed_at: null, inbox_closed_at: null, inbox_stashed_at: null, inbox_stash_hidden: null });
    expect((await w.get(look)).status).toBe("scheduled");
    expect((await w.get(a)).stop_record).toBeUndefined();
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

  test("an adopted session is locked as a started one is: persistent and private to its owner", async () => {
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

describe("a closed orchestrator and what others send it", () => {
  const ends = { killed: { inbox_killed_at: NOW }, closed: { inbox_dismissed_at: NOW, inbox_closed_at: NOW }, completed: { status: "completed" } };
  for (const [name, patch] of Object.entries(ends)) test(`${name}: another session's send is refused, an automatic one waits held, and neither wakes it; its owner's message does and takes the note along`, async () => {
    const w = await world();
    const a = await w.seat(w.p1, "jx7pri1", patch);
    const before = await w.get(a);
    const send = (args: object) => w.t.mutation(api.pendingMessages.sendSessionMessage, { to: "jx7pri1", api_token: ADA, body: "the fix is in", ...args } as any);
    await expect(send({ from: "jx7ada1", wake: true })).rejects.toThrow('cast priorities tell pri-1');
    expect(await queued(w, a)).toEqual([]);

    const enqueue = (fields: object) => w.t.run(async (ctx: any) => enqueuePendingMessage(ctx, await ctx.db.get(a), w.ada, { content: "x", ...fields } as any));
    await enqueue({ content: "a trigger fired", origin: "scheduler" });
    await enqueue({ content: "a worker settled" });
    expect((await queued(w, a, ["held"])).map((m) => m.content)).toEqual(["a trigger fired", "a worker settled"]);
    expect(await w.get(a)).toEqual(before);

    await enqueue({ content: "Where are we?", human: true });
    expect((await queued(w, a, ["pending"])).map((m) => m.content).sort()).toEqual(["Where are we?", "a trigger fired", "a worker settled"]);
    expect(await w.t.run(async (ctx: any) => sessionRun(ctx, await ctx.db.get(w.p1)))).toBe(true);
  });

  test("Done in the app closes it by the same rule: what an automation sends waits held, and its owner's message brings it back with it", async () => {
    const w = await world();
    const a = await w.seat(w.p1, "jx7pri1");
    await w.t.run(async (ctx: any) => {
      const patch = { inbox_dismissed_at: NOW };
      const doc = await ctx.db.get(a);
      await ctx.db.patch(a, patch);
      await applyHideTransition(ctx, doc, patch, { forceKill: true, cause: "web:killSession" });
    });
    expect((await w.get(a)).inbox_killed_at).toBeDefined();
    const enqueue = (fields: object) => w.t.run(async (ctx: any) => enqueuePendingMessage(ctx, await ctx.db.get(a), w.ada, { content: "x", ...fields } as any));
    await enqueue({ content: "a trigger fired", origin: "scheduler" });
    expect((await queued(w, a, ["held"])).map((m) => m.content)).toEqual(["a trigger fired"]);
    await enqueue({ content: "Where are we?", human: true });
    expect((await queued(w, a, ["pending"])).map((m) => m.content).sort()).toEqual(["Where are we?", "a trigger fired"]);
    expect((await w.get(a)).inbox_killed_at).toBeUndefined();
  });

  test("a running one, and a closed session that runs no priority, take a session's send as before", async () => {
    const w = await world();
    const running = await w.seat(w.p1, "jx7pri1");
    const other = await w.conv("jx7oth1", { inbox_killed_at: NOW });
    for (const [to, conv] of [["jx7pri1", running], ["jx7oth1", other]] as const) {
      await w.t.mutation(api.pendingMessages.sendSessionMessage, { to, from: "jx7ada1", api_token: ADA, body: "hi", wake: true } as any);
      expect(await queued(w, conv, ["pending"])).toHaveLength(1);
    }
    expect((await w.get(other)).inbox_killed_at).toBeUndefined();
  });
});
