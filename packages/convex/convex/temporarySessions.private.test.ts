// Temporary means nobody else sees it: marking refuses a session that is shared, and a write that shares or publishes
// one makes it permanent. A seat (a role's or a priority's session) and a schedule that last ran in a session are
// pointers too, the seat and the run link end its being temporary.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { announceSeating } from "./anchors";
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { patchTask } from "./lib/agentTaskRows";
import { writeShareToken } from "./lib/shareToken";
import { HOUR, convOf, phase, row, rowOf, setup, sweep, temporary, type World } from "./temporarySessions.testkit";
import type { Id } from "./_generated/dataModel";

const plain = (w: World, extra: Record<string, unknown> = {}): Promise<Id<"conversations">> =>
  w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", ...extra }));
const mark = (w: World, conv: Id<"conversations">) => w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv });
const tempRows = (w: World) => w.t.run((ctx: any) => ctx.db.query("temporary_sessions").collect());

describe("marking a session that is not private right now", () => {
  const shared: Record<string, (w: World) => Promise<Id<"conversations">>> = {
    "a session on the team's board": (w) => plain(w, { team_id: w.team, is_private: false }),
    "a team session with no privacy set": (w) => plain(w, { team_id: w.team }),
    "a session visible to the team by its visibility": (w) => plain(w, { team_id: w.team, is_private: true, team_visibility: "full" }),
    "a session with a public flag": (w) => plain(w, { is_private: false }),
    "a session with a share link": (w) => plain(w, { is_private: true, share_token: crypto.randomUUID() }),
    "a session with a collaborator": async (w) => { const c = await plain(w, { is_private: true }); await w.t.run((ctx: any) => row(ctx, "collab_grants", { conversation_id: c })); return c; },
    "a session handed to a teammate": async (w) => { const c = await plain(w, { is_private: true }); await w.t.run((ctx: any) => row(ctx, "session_owners", { conversation_id: c, user_id: w.mate, added_by: w.me, added_at: 1 })); return c; },
    "a session with a read grant for a teammate": async (w) => { const c = await plain(w, { is_private: true }); await w.t.run((ctx: any) => row(ctx, "conversation_read_grants", { conversation_id: c, user_id: w.mate, granted_by: w.me, source: "mention", created_at: 1 })); return c; },
    "a session with a guest": async (w) => { const c = await plain(w, { is_private: true }); await w.t.run((ctx: any) => row(ctx, "session_guests", { conversation_id: c, name: "g", created_at: 1 })); return c; },
  };
  for (const [what, make] of Object.entries(shared)) {
    test(`${what} is refused, and no row is made`, async () => {
      const w = await setup();
      const conv = await make(w);
      await expect(mark(w, conv)).rejects.toThrow(/Only a private session can be temporary/);
      expect(await tempRows(w)).toEqual([]);
    });
  }

  test("a private session is marked, and one with no privacy set and no team is locked private", async () => {
    const w = await setup();
    const own = await plain(w, { is_private: true, team_id: w.team, team_visibility: "private" });
    const bare = await plain(w);
    expect(await mark(w, own)).toMatchObject({ phase: "active" });
    expect(await mark(w, bare)).toMatchObject({ phase: "active" });
    expect(await convOf(w.t, bare)).toMatchObject({ is_private: true, team_visibility: "private" });
  });
});

describe("a write that shares a temporary session ends its being temporary", () => {
  test("a share link minted for it", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await w.t.run(async (ctx: any) => writeShareToken(ctx, "conversations", await ctx.db.get(conv), crypto.randomUUID(), w.me));
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "share" });
    await sweep(w.t);
    expect((await convOf(w.t, conv)).temporary_expired_at).toBeUndefined();
  });

  test("a link minted for another table's row leaves it alone", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await w.t.run(async (ctx: any) => { const doc = await row(ctx, "docs", { user_id: w.me }); await writeShareToken(ctx, "docs", await ctx.db.get(doc), crypto.randomUUID(), w.me); });
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("a visibility change to the team, or to anyone with a link", async () => {
    const w = await setup();
    const toTeam = await temporary(w, 3 * HOUR);
    const toPublic = await temporary(w, 3 * HOUR);
    await w.t.run(async (ctx: any) => patchConversationVisibility(ctx, await ctx.db.get(toTeam), { is_private: false, team_visibility: "full" }));
    await w.t.run(async (ctx: any) => patchConversationVisibility(ctx, await ctx.db.get(toPublic), { is_private: false }));
    expect(await rowOf(w.t, toTeam)).toMatchObject({ phase: "permanent", permanent_reason: "share" });
    expect(await rowOf(w.t, toPublic)).toMatchObject({ phase: "permanent", permanent_reason: "share" });
  });
});

describe("a seat is a trace", () => {
  const seated: Record<string, [string, (w: World, conv: Id<"conversations">) => Promise<unknown>]> = {
    "a persistent session": ["seat", (w, c) => w.t.run((ctx: any) => ctx.db.patch(c, { persistent: true }))],
    "a role's standing session": ["seat", (w, c) => w.t.run(async (ctx: any) => ctx.db.patch(c, { standing_role_id: await row(ctx, "org_roles", {}) }))],
    "an anchor's session": ["seat", (w, c) => w.t.run(async (ctx: any) => ctx.db.patch(c, { anchor_id: await row(ctx, "anchors", {}) }))],
    "a priority's own session": ["priority", (w, c) => w.t.run(async (ctx: any) => { const p = await row(ctx, "priorities", { session_id: c }); await ctx.db.patch(c, { priority_id: p }); })],
  };
  for (const [what, [reason, make]] of Object.entries(seated)) {
    test(`${what} found after the mark is permanent at the sweep, and is never expired`, async () => {
      const w = await setup();
      const conv = await temporary(w, 3 * HOUR);
      await make(w, conv);
      await sweep(w.t);
      expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: reason });
      expect((await convOf(w.t, conv)).temporary_expired_at).toBeUndefined();
    });

    test(`${what} is refused when marking`, async () => {
      const w = await setup();
      const conv = await plain(w, { is_private: true });
      await make(w, conv);
      await expect(mark(w, conv)).rejects.toThrow();
      expect(await tempRows(w)).toEqual([]);
    });

    test(`${what} found in the grace day keeps the session at the delete`, async () => {
      const w = await setup();
      const conv = await temporary(w, 3 * HOUR);
      await sweep(w.t);
      await make(w, conv);
      await w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").first(); await ctx.db.patch(r._id, { delete_at: Date.now() - 1000 }); });
      await sweep(w.t);
      expect(await convOf(w.t, conv)).not.toBeNull();
      expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: reason });
    });
  }

  test("a session another filing put under a priority, not as its own session, is no seat", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await w.t.run(async (ctx: any) => { const p = await row(ctx, "priorities", {}); await ctx.db.patch(conv, { priority_id: p }); });
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
  });

  test("adopting the session as a seat makes it permanent first", async () => {
    const w = await setup();
    const conv = await temporary(w, 60_000);
    await w.t.run((ctx: any) => announceSeating(ctx, conv, w.me, undefined));
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "seat" });
  });
});

describe("a schedule that last ran in the session", () => {
  test("patching the run onto the schedule makes the session permanent, as schedule while armed and as task when spent", async () => {
    const w = await setup();
    const armed = await temporary(w, 60_000);
    const spent = await temporary(w, 60_000);
    await w.t.run(async (ctx: any) => {
      const a = await ctx.db.get(await row(ctx, "agent_tasks", { user_id: w.me, status: "scheduled" }));
      await patchTask(ctx, a, { last_run_conversation_id: armed });
      const b = await ctx.db.get(await row(ctx, "agent_tasks", { user_id: w.me, status: "completed" }));
      await patchTask(ctx, b, { last_run_conversation_id: spent });
    });
    expect(await rowOf(w.t, armed)).toMatchObject({ phase: "permanent", permanent_reason: "schedule" });
    expect(await rowOf(w.t, spent)).toMatchObject({ phase: "permanent", permanent_reason: "task" });
  });

  test("a schedule of the owner's that last ran there is found whenever it was made, at the mark and at the delete", async () => {
    const w = await setup();
    const conv = await plain(w, { is_private: true });
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 130; i++) await row(ctx, "agent_tasks", { user_id: w.me, status: "completed", run_at: i + 1 });
      await row(ctx, "agent_tasks", { user_id: w.me, status: "completed", last_run_conversation_id: conv });
    });
    await expect(mark(w, conv)).rejects.toThrow(/Something already points at this session \(task\)/);
  });
});
