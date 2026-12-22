// The delete's last check and the traces that need a person besides the runner: what points at a session from a
// table no index finds, a teammate who can reach it, a pass that runs out of budget and must go on, a Keep that
// comes after a trace. A missed write hook must never cost a session something points at.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { addSessionOwnerRow, addSessionTeamOwnerRow } from "./sessionOwners";
import { deleteTemporarySessionRows } from "./lib/temporarySessions";
import { makePermanent } from "./lib/accessKeys";
import { HOUR, convOf, phase, row, rowOf, setup, sweep, temporary, type World, due } from "./temporarySessions.testkit";
import type { Id } from "./_generated/dataModel";

const exists = (w: World, id: unknown) => w.t.run(async (ctx: any) => !!(await ctx.db.get(id)));
const insert = (w: World, table: string, fields: Record<string, unknown>) => w.t.run((ctx: any) => row(ctx, table, fields));

describe("a person besides the runner who can reach the session", () => {
  const found: Record<string, (w: World, conv: Id<"conversations">) => Promise<unknown>> = {
    "an owner row for a teammate": (w, c) => insert(w, "session_owners", { conversation_id: c, user_id: w.mate, added_by: w.me, added_at: 1 }),
    "a team that owns it": (w, c) => insert(w, "session_team_owners", { conversation_id: c, team_id: w.team, added_by: w.me, added_at: 1 }),
    "a read grant for a teammate": (w, c) => insert(w, "conversation_read_grants", { conversation_id: c, user_id: w.mate, granted_by: w.me, source: "mention", created_at: 1 }),
    "a guest of its share link": (w, c) => insert(w, "session_guests", { conversation_id: c, name: "g", created_at: 1 }),
    "an owner that is not the runner": (w, c) => w.t.run((ctx: any) => ctx.db.patch(c, { owner_user_id: w.mate })),
  };
  for (const [what, make] of Object.entries(found)) {
    test(`${what} makes it permanent at the sweep, and nothing is deleted`, async () => {
      const w = await setup();
      const conv = await temporary(w, 3 * HOUR);
      await make(w, conv);
      await sweep(w.t);
      expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "teammate" });
      expect((await convOf(w.t, conv)).temporary_expired_at).toBeUndefined();
    });
  }

  test("the runner's own owner row and own read grant are no trace", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await insert(w, "session_owners", { conversation_id: conv, user_id: w.me, added_by: w.me, added_at: 1 });
    await insert(w, "conversation_read_grants", { conversation_id: conv, user_id: w.me, granted_by: w.me, source: "mention", created_at: 1 });
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
  });

  test("the write path says so at once: handing the session to a teammate, or a team taking it", async () => {
    const w = await setup();
    const handed = await temporary(w, 60_000);
    const own = await temporary(w, 60_000);
    const team = await temporary(w, 60_000);
    await w.t.run((ctx: any) => addSessionOwnerRow(ctx, own, w.me, w.me));
    expect(await phase(w.t, own)).toBe("active");
    await w.t.run((ctx: any) => addSessionOwnerRow(ctx, handed, w.mate, w.me, "yours now"));
    expect(await rowOf(w.t, handed)).toMatchObject({ phase: "permanent", permanent_reason: "teammate" });
    await w.t.run((ctx: any) => addSessionTeamOwnerRow(ctx, team, w.team, w.me));
    expect(await rowOf(w.t, team)).toMatchObject({ phase: "permanent", permanent_reason: "teammate" });
  });

  test("a teammate who got in during the grace day stops the delete, and the session comes back", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await w.t.run((ctx: any) => row(ctx, "session_owners", { conversation_id: conv, user_id: w.mate, added_by: w.me, added_at: 1 }));
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).not.toBeNull();
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "teammate" });
  });
});

describe("what no index finds is found by the delete's last check, and by marking", () => {
  const at = Date.now();
  const unindexed: Record<string, [string, (w: World, c: Id<"conversations">, sid: string) => Promise<unknown>]> = {
    "a decision": ["decision", (w, c) => insert(w, "decisions", { user_id: w.me, conversation_id: c })],
    "a task comment": ["task", (w, c) => insert(w, "task_comments", { conversation_id: c })],
    "a message share": ["share", async (w, c) => insert(w, "message_shares", { message_id: await insert(w, "messages", { conversation_id: c, role: "user", content: "hi" }), user_id: w.me })],
    "an event group it was sent to fix": ["task", (w, c) => insert(w, "event_groups", { fix_conversation_id: c, last_seen: at + 1000 })],
    "a project update written from it": ["project", (w, c) => insert(w, "project_updates", { conversation_id: c, user_id: w.me })],
    "a comment on a project update": ["project", (w, c) => insert(w, "project_update_comments", { conversation_id: c })],
    "a plan that lists it": ["plan", (w, c) => insert(w, "plans", { user_id: w.me, session_ids: [c] })],
    "a task that lists it": ["task", (w, c) => insert(w, "tasks", { user_id: w.me, conversation_ids: [c] })],
    "an armed schedule that targets it": ["schedule", (w, c) => insert(w, "agent_tasks", { user_id: w.me, target_conversation_id: c, status: "scheduled" })],
    "a finished schedule that targets it": ["task", (w, c) => insert(w, "agent_tasks", { user_id: w.me, target_conversation_id: c, status: "completed" })],
    "a chat line that mentions it": ["chat", (w, c) => insert(w, "chat_messages", { team_id: w.team, user_id: w.me, created_at: at + 1000, mentions: [{ kind: "session", conversation_id: c }] })],
  };
  for (const [what, [reason, make]] of Object.entries(unindexed)) {
    test(`${what}: the delete makes the session permanent as ${reason}, and deletes nothing`, async () => {
      const w = await setup();
      const conv = await temporary(w, 3 * HOUR);
      await sweep(w.t);
      expect(await phase(w.t, conv)).toBe("expired");
      const pointer = await make(w, conv, (await convOf(w.t, conv)).session_id);
      await due(w.t);
      await sweep(w.t);
      expect(await convOf(w.t, conv)).not.toBeNull();
      expect(await exists(w, pointer)).toBe(true);
      expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: reason });
      expect((await convOf(w.t, conv)).temporary_expired_at).toBeUndefined();
    });

    test(`${what}: it already exists when the session is marked, so marking is refused`, async () => {
      const w = await setup();
      const conv: Id<"conversations"> = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", is_private: true }));
      await make(w, conv, "");
      await expect(w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv })).rejects.toThrow(/Something already points at this session/);
    });
  }

  test("a trace after Keep replaces the reason, so marking it again is refused and the delete never runs", async () => {
    const w = await setup();
    const conv = await temporary(w, 60_000);
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv });
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "kept" });
    await insert(w, "decisions", { user_id: w.me, conversation_id: conv });
    await w.t.run((ctx: any) => makePermanent(ctx, conv, "decision"));
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "decision" });
    await expect(w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv })).rejects.toThrow(/decision/);
  });

  test("a trace written by a path nobody hooked is still caught when the session is marked again after a Keep", async () => {
    const w = await setup();
    const conv = await temporary(w, 60_000);
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv });
    await insert(w, "message_shares", { message_id: await insert(w, "messages", { conversation_id: conv, role: "user", content: "x" }), user_id: w.me });
    await expect(w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv })).rejects.toThrow(/Something already points at this session \(share\)/);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent" });
  });
});

describe("a pass that runs out of budget goes on from where it stopped", () => {
  const passes = async (w: World, budget: number, max = 200) => {
    let n = 0;
    for (;;) {
      const r = await w.t.run(async (ctx: any) => { const t = await ctx.db.query("temporary_sessions").first(); return t ? deleteTemporarySessionRows(ctx, t, { left: budget }) : "done"; });
      n++;
      if (r !== "more") return { outcome: r, n };
      if (n >= max) throw new Error("the delete never ended");
    }
  };

  test("the last check reads a table of many rows over several passes, finds the pointer at its end and keeps the session", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 260; i++) await row(ctx, "task_comments", { author: "x" });
      await row(ctx, "task_comments", { conversation_id: conv });
    });
    await due(w.t);
    const { outcome, n } = await passes(w, 120);
    expect(outcome).toBe("permanent");
    expect(n).toBeGreaterThan(2);
    expect(await convOf(w.t, conv)).not.toBeNull();
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "task" });
  });

  test("the scrub over more rows than one pass can read ends, and takes the session out of every row, with none capped", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    const other = await insert(w, "conversations", { user_id: w.me, session_id: "other" });
    const memory: unknown[] = [];
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 450; i++) memory.push(await row(ctx, "project_memory", { workspace: `user:${w.me}`, project_path: `/p/${i % 3}`, user_id: w.me, conversation_ids: [other] }));
      memory.push(await row(ctx, "project_memory", { workspace: `user:${w.me}`, project_path: "/p/9", user_id: w.me, conversation_ids: [other, conv] }));
      memory.push(await row(ctx, "project_memory", { workspace: `user:${w.me}`, project_path: "/p/9", user_id: w.me, conversation_ids: [conv] }));
      for (let i = 0; i < 900; i++) await row(ctx, "patterns", { user_id: w.me, source_conversation_id: other });
      await row(ctx, "patterns", { user_id: w.me, source_conversation_id: conv });
    });
    await due(w.t);
    const { outcome, n } = await passes(w, 150);
    expect(outcome).toBe("done");
    expect(n).toBeGreaterThan(4);
    expect(await convOf(w.t, conv)).toBeNull();
    const rows = await w.t.run((ctx: any) => ctx.db.query("project_memory").collect());
    expect(rows).toHaveLength(451);
    expect(rows.filter((r: any) => r.conversation_ids.some((c: unknown) => String(c) === String(conv)))).toEqual([]);
    expect(rows.filter((r: any) => r.conversation_ids.length === 2)).toEqual([]);
    expect(await w.t.run((ctx: any) => ctx.db.query("patterns").collect())).toHaveLength(900);
  });

  test("the delete is committed to before the first scrub pass: no Keep, no revive, from the moment the check ends", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 600; i++) await row(ctx, "patterns", { user_id: w.me, source_conversation_id: conv }); });
    await due(w.t);
    const first = await w.t.run(async (ctx: any) => deleteTemporarySessionRows(ctx, await ctx.db.query("temporary_sessions").first(), { left: 150 }));
    expect(first).toBe("more");
    expect(await phase(w.t, conv)).toBe("deleting");
    expect(await convOf(w.t, conv)).not.toBeNull();
    await expect(w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv })).rejects.toThrow(/already being deleted/);
    expect(await phase(w.t, conv)).toBe("deleting");
    expect((await passes(w, 300)).outcome).toBe("done");
    expect(await convOf(w.t, conv)).toBeNull();
  });
});

describe("what other people and presence hold about the session", () => {
  test("a teammate's notification, bookmark and read marker from when it was shared go, and a row on another session stays", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    const other = await insert(w, "conversations", { user_id: w.me, session_id: "other", team_id: w.team });
    const theirs = async (c: unknown) => [
      await insert(w, "notifications", { recipient_user_id: w.mate, conversation_id: c, message: "idle" }),
      await insert(w, "bookmarks", { user_id: w.mate, conversation_id: c }),
      await insert(w, "session_reads", { user_id: w.mate, conversation_id: c }),
      await insert(w, "inbox_hides", { user_id: w.mate, conversation_id: c }),
    ];
    const gone = await theirs(conv);
    const stays = await theirs(other);
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    for (const id of gone) expect(await exists(w, id)).toBe(false);
    for (const id of stays) expect(await exists(w, id)).toBe(true);
  });

  test("presence keeps its row and loses the pointer, and a person's open-session pointer is cleared", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    const sibling = await insert(w, "conversations", { user_id: w.me, session_id: "sib" });
    const pass = await insert(w, "recovery_passes", {
      user_id: w.me, started_at: 1, turns: [{ id: conv, at: 1, account: "me@x.org" }, { id: sibling, at: 1 }],
    });
    const presence = await insert(w, "user_presence", { user_id: w.mate, viewing_conversation_id: conv, last_seen: 5, last_input_at: 7 });
    const state = await insert(w, "client_state", { user_id: w.me, current_conversation_id: String(conv) });
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    const p = await w.t.run((ctx: any) => ctx.db.get(presence));
    expect(p).toMatchObject({ last_seen: 5, last_input_at: 7 });
    expect((await w.t.run((ctx: any) => ctx.db.get(pass))).turns).toEqual([{ id: sibling, at: 1 }]);
    expect(p.viewing_conversation_id).toBeUndefined();
    expect((await w.t.run((ctx: any) => ctx.db.get(state))).current_conversation_id).toBeUndefined();
  });

  test("a day that covers other sessions keeps its prose and the others' lines, and a day that held only this session goes", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    const sibling = await insert(w, "conversations", { user_id: w.me, session_id: "sib" });
    const t = Date.now() - 2 * HOUR;
    const ev = (id: unknown, title: string) => ({ time: t, t: "10:00", event: title, type: "session", session_id: id, session_title: title });
    const date = new Date(t).toISOString().slice(0, 10);
    const shared = await insert(w, "day_timelines", { user_id: w.me, date, events: [ev(conv, "Mine"), ev(sibling, "Theirs")], narrative: "a shared day" });
    const solo = await insert(w, "day_timelines", { user_id: w.me, date: new Date(t - 24 * HOUR).toISOString().slice(0, 10), events: [ev(conv, "Mine")], narrative: "x" });
    const others = await insert(w, "day_timelines", { user_id: w.me, date: new Date(t - 48 * HOUR).toISOString().slice(0, 10), events: [ev(sibling, "Theirs")], narrative: "y" });
    const soloInWindow = await insert(w, "digests", { user_id: w.me, scope: "day", date, narrative: "n", events: [ev(conv, "Mine")] });
    const sharedDigest = await insert(w, "digests", { user_id: w.me, scope: "week", date, narrative: "a shared week", events: [ev(conv, "Mine"), ev(sibling, "Theirs")] });
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    const d = await w.t.run((ctx: any) => ctx.db.get(shared));
    expect(d.events.map((e: any) => e.session_title)).toEqual(["Theirs"]);
    expect(d.narrative).toBe("a shared day");
    expect(await exists(w, solo)).toBe(false);
    expect(await exists(w, others)).toBe(true);
    expect(await exists(w, soloInWindow)).toBe(false);
    const wk = await w.t.run((ctx: any) => ctx.db.get(sharedDigest));
    expect(wk.events.map((e: any) => e.session_title)).toEqual(["Theirs"]);
    expect(wk.narrative).toBe("a shared week");
  });
});

describe("Delete now on a hosted session", () => {
  test("a queued turn that would carry on after the stop is dropped, no turn runs after it, and the session expires", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { agent_type: "codecast" });
    const running = await insert(w, "assistant_turns", { conversation_id: conv, user_id: w.me, status: "running", started_at: Date.now() - 3 * HOUR });
    await insert(w, "assistant_turns", { conversation_id: conv, user_id: w.me, status: "queued", continues: running, cost_reserved_usd: 0 });
    expect(await w.as(w.me).mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: conv })).toMatchObject({ status: "expired" });
    const turns = await w.t.run((ctx: any) => ctx.db.query("assistant_turns").collect());
    expect(turns.filter((t: any) => t.status === "running" || t.status === "queued")).toEqual([]);
    expect(await phase(w.t, conv)).toBe("expired");
    expect((await convOf(w.t, conv)).temporary_expired_at).toBeDefined();
  });
});
