// A priority passed to a teammate (priorityHandoff.ts): the priority, the
// sessions and the open tasks its owner held on it become the teammate's;
// what others hold on it stays theirs. The world is prioritiesWorld.testkit.ts.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { NOW, holdClock, pri, world } from "./prioritiesWorld.testkit";
import { listSessionOwnerIds } from "./sessionOwners";
import type { Id } from "./_generated/dataModel";

setDefaultTimeout(60_000);
holdClock();

async function passed() {
  const w = await world();
  const { t, ada, bea, acme, p1 } = w;
  const extra = await t.run(async (ctx) => {
    // ct-2 (open) and ct-1 (done) are Ada's; ct-3 (open) is Bea's already.
    for (const [short_id, assignee] of [["ct-1", ada], ["ct-2", ada], ["ct-3", bea]] as const) {
      const task = (await ctx.db.query("tasks").withIndex("by_short_id", (q) => q.eq("short_id", short_id)).first())!;
      await ctx.db.patch(task._id, { assignee: String(assignee) });
    }
    // Ada dismissed c1 from her inbox; Bea runs a session of her own on pri-1.
    await ctx.db.patch(w.c1, { inbox_dismissed_at: NOW - 1000, priority_set_by: "pass" } as any);
    const beas = await ctx.db.insert("conversations", {
      user_id: bea, team_id: acme, agent_type: "claude_code", session_id: "beas", short_id: "jx7bea9", title: "Bea's start",
      started_at: NOW, updated_at: NOW, message_count: 1, is_private: false, team_visibility: "full", status: "active", priority_id: p1, priority_set_by: "link",
    } as any);
    await ctx.db.insert("priority_corrections", {
      user_id: ada, workspace: w.ws, priority_id: p1, text: "this is about sync", status: "pending", created_at: NOW,
      snapshot: { short_id: "pri-1", title: "Priority pri-1", summary: "", status: "active" },
    } as any);
    // Notes Ada's sessions told it, each quoting her line there: one from a team session, one from her private c3.
    for (const [conv, line] of [[w.c1, "ship the sync fix"], [w.c3, "my private aside"]] as const) {
      await ctx.db.insert("priority_notes", { priority_id: p1, owner: ada, text: "a note", wake: false, source_conversation_id: conv, source_line: line, source_kind: "session", created_at: NOW } as any);
    }
    // Its progress: a goal change and the estimate written with it, sharing a moment.
    for (const kind of ["goal", "estimate"] as const) await ctx.db.insert("priority_progress", { priority_id: p1, owner: ada, kind, created_at: NOW } as any);
    // A private session of Ada's that she and Bea already co-own: Bea reads it as an owner.
    const both = await ctx.db.insert("conversations", {
      user_id: ada, team_id: acme, agent_type: "claude_code", session_id: "both", short_id: "jx7both", title: "Ours",
      started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, team_visibility: "private", status: "active", priority_id: p1,
    } as any);
    for (const u of [ada, bea]) await ctx.db.insert("session_owners", { conversation_id: both, user_id: u, added_by: ada, added_at: NOW });
    return { beas, both };
  });
  return { ...w, ...extra };
}

/** Runs the pass's scheduled pages (tasks, then sessions) and what they schedule in turn. */
async function drain(t: any) {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 5));
    await t.finishInProgressScheduledFunctions();
  }
}

describe("passing a priority to a teammate", () => {
  test("the priority, Ada's sessions on it and her open tasks become Bea's; Bea's own session and finished work keep who held them", async () => {
    const { t, as, ada, bea, p1, c1, c3, beas, both } = await passed();
    const row = await as(ada).mutation(pri.pass, { short_id: "pri-1", to: String(bea) });
    expect(row).toMatchObject({ short_id: "pri-1", mine: false, owner: "Bea" });
    await drain(t);

    const after = await t.run(async (ctx) => {
      const p = (await ctx.db.get(p1))!;
      const assignees = Object.fromEntries(await Promise.all(["ct-1", "ct-2", "ct-3"].map(async (s) =>
        [s, (await ctx.db.query("tasks").withIndex("by_short_id", (q) => q.eq("short_id", s)).first())!.assignee])));
      const owners = async (c: Id<"conversations">) => (await listSessionOwnerIds(ctx, c)).map(String);
      const conv1 = (await ctx.db.get(c1))!;
      const corrections = await ctx.db.query("priority_corrections").withIndex("by_priority_created", (q) => q.eq("priority_id", p1)).collect();
      const notes = await ctx.db.query("notifications").collect();
      const told = await ctx.db.query("priority_notes").withIndex("by_priority_created", (q) => q.eq("priority_id", p1)).collect();
      const progress = await ctx.db.query("priority_progress").withIndex("by_priority_created", (q) => q.eq("priority_id", p1)).collect();
      return {
        owner: String(p.user_id), person_pos: p.person_pos,
        assignees,
        c1: { owners: await owners(c1), dismissed: !!(conv1 as any).inbox_dismissed_at, set_by: conv1.priority_set_by, priority: String(conv1.priority_id) },
        c3: await owners(c3),
        beas: await owners(beas),
        both: await owners(both),
        corrections: corrections.map((c) => String(c.user_id)),
        told: told.map((n) => [String(n.owner), n.source_line ?? null]),
        progress: progress.map((e) => String(e.owner)),
        notified: notes.filter((n: any) => String(n.recipient_user_id) === String(bea)).map((n: any) => n.type),
        notice: notes.filter((n: any) => String(n.recipient_user_id) === String(bea)).map((n: any) => [n.entity_type, n.entity_id, n.message]),
      };
    });
    expect(after.owner).toBe(String(bea));
    expect(after.assignees).toEqual({ "ct-1": String(ada), "ct-2": String(bea), "ct-3": String(bea) });
    // Bea owns it in Ada's place; it stays on the priority, filed by a person so neither pass moves it, and stays dismissed.
    expect(after.c1).toEqual({ owners: [String(bea)], dismissed: true, set_by: "person", priority: String(p1) });
    // A private session of Ada's stays hers: the pass never opens it to Bea.
    expect(after.c3).toEqual([]);
    // One she and Bea co-own goes to Bea alone: Bea could already read it.
    expect(after.both).toEqual([String(bea)]);
    // Bea's own session is untouched: nobody was added to it.
    expect(after.beas).toEqual([]);
    expect(after.corrections).toEqual([String(bea)]);
    // The notes go with it; the line quoted from her private session stays behind. The last one says who passed it.
    expect(after.told).toEqual([[String(bea), "ship the sync fix"], [String(bea), null], [String(bea), null]]);
    expect(after.progress).toEqual([String(bea), String(bea)]);
    // Told once (no session per session or task).
    expect(after.notified.filter((type: string) => type === "task_assigned")).toEqual([]);
    expect(after.notified.filter((type: string) => type === "priority_passed").length).toBe(1);
    // The notice opens the priority itself.
    expect(after.notice).toEqual([["priority", "pri-1", 'passed you pri-1 "Priority pri-1", with 2 sessions and 1 open task']]);

    // Bea's now, last in her order.
    expect(await as(bea).query(pri.show, { short_id: "pri-1" })).toMatchObject({ mine: true, owner: "Bea", rank: 1 });
  });

  test("told even when nothing of Ada's moves and no priority session starts for Bea", async () => {
    const { t, as, ada, bea, p1, c1, both } = await passed();
    // Every session of Ada's on it is private to her, and Bea runs no priority sessions.
    await t.run(async (ctx) => {
      await ctx.db.patch(c1, { is_private: true, team_visibility: "private" } as any);
      for (const row of await ctx.db.query("session_owners").withIndex("by_conversation", (q: any) => q.eq("conversation_id", both)).collect()) {
        if (String(row.user_id) === String(bea)) await ctx.db.delete(row._id);
      }
    });
    await as(ada).mutation(pri.pass, { short_id: "pri-1", to: String(bea) });
    await drain(t);
    const after = await t.run(async (ctx) => ({
      p: (await ctx.db.get(p1))!,
      notes: (await ctx.db.query("notifications").collect()).filter((n: any) => String(n.recipient_user_id) === String(bea)),
    }));
    expect([String(after.p.user_id), after.p.session_id ?? null]).toEqual([String(bea), null]);
    expect(after.notes.map((n: any) => [n.type, n.entity_type, n.entity_id, n.message])).toEqual([
      ["priority_passed", "priority", "pri-1", 'passed you pri-1 "Priority pri-1", with 1 open task'],
    ]);
  });

  test("its picker lists the team's people but its owner, to its owner alone; a personal priority has none", async () => {
    const { t, as, ada, bea } = await passed();
    await t.run(async (ctx) => {
      const acme = (await ctx.db.query("teams").collect()).find((x: any) => x.name === "Acme")!._id;
      const bot = await ctx.db.insert("users", { name: "Helper", is_bot: true } as any);
      await ctx.db.insert("team_memberships", { user_id: bot, team_id: acme, role: "member", joined_at: 1 } as any);
    });
    expect(await as(ada).query(pri.takers, { short_id: "pri-1" })).toEqual({ _id: "pri-1", people: [{ _id: String(bea), name: "Bea", image: null }] });
    expect(await as(ada).query(pri.takers, { short_id: "pri-5" })).toEqual({ _id: "pri-5", people: [] });
    expect(await as(bea).query(pri.takers, { short_id: "pri-1" })).toBeNull();
  });

  test("refused: a personal priority, someone off its team, oneself, and a priority that is not yours", async () => {
    const { as, ada, bea, cy } = await passed();
    await expect(as(ada).mutation(pri.pass, { short_id: "pri-5", to: String(bea) })).rejects.toThrow(/personal workspace/);
    await expect(as(ada).mutation(pri.pass, { short_id: "pri-1", to: String(cy) })).rejects.toThrow(/not on pri-1's team/);
    await expect(as(ada).mutation(pri.pass, { short_id: "pri-1", to: String(ada) })).rejects.toThrow(/already yours/);
    await expect(as(bea).mutation(pri.pass, { short_id: "pri-1", to: String(bea) })).rejects.toThrow(/only they can change it/);
  });
});
