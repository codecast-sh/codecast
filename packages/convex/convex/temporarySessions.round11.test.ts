// Follow-ups owed after the server PR. A review verdict given before the mark on a teammate's team task names the session, so the
// full check reads the team's tasks written since the session began, and a plan entry written with the session's short id is
// recognised, compared only with the entry's writer.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { fullTraceCheck } from "./lib/temporaryFullTrace";
import { HOUR, convOf, row, rowOf, setup, sweep, temporary, due, type World } from "./temporarySessions.testkit";

const bare = (w: World, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", is_private: true, ...extra }));
const mark = (w: World, conv: any) => w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv });
const token = async (w: World) => {
  const t = "7".repeat(64);
  await w.t.run(async (ctx: any) => ctx.db.insert("api_tokens", { user_id: w.me, token_hash: await hashToken(t), name: "cli", created_at: 1, last_used_at: 1 }));
  return t;
};
const check = (w: World, conv: any, budget = { left: 1000 }) =>
  w.t.run(async (ctx: any) => fullTraceCheck(ctx, await ctx.db.get(conv), [(await ctx.db.get(conv)).session_id], budget, undefined));
const teamTask = (w: World, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => row(ctx, "tasks", { user_id: w.mate, team_id: w.team, workspace: `team:${w.team}`, short_id: "ct-verdict", title: "T", status: "in_review", updated_at: 1, created_at: 1, ...extra }));
const teamPlan = (w: World, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => row(ctx, "plans", { user_id: w.mate, team_id: w.team, workspace: `team:${w.team}`, short_id: "pl-short1", title: "Plan", updated_at: Date.now() + 10, ...extra }));
const teamDoc = (w: World, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => row(ctx, "docs", { user_id: w.mate, team_id: w.team, workspace: `team:${w.team}`, title: "Doc", updated_at: 1, created_at: 1, ...extra }));

describe("a review verdict given before the mark on a teammate's team task", () => {
  test("tasks.update stamps the task, and marking the session is refused", async () => {
    const w = await setup();
    const t = await token(w);
    const conv = await bare(w, { session_id: "sess-v1" });
    await Bun.sleep(5);
    const task = await teamTask(w);
    await w.t.mutation(api.tasks.update, { api_token: t, short_id: "ct-verdict", conversation_id: String(conv), review_verdict: "approve" } as any);
    const after = await w.t.run((ctx: any) => ctx.db.get(task));
    expect(after.review_verdict).toMatchObject({ verdict: "approve", by_conversation_id: conv });
    expect(after.updated_at).toBeGreaterThan(1);
    await expect(mark(w, conv)).rejects.toThrow(/Something already points at this session \(task\)/);
  });

  test("the delete's last check finds it when no hook ran, and the session comes back", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { session_id: "sess-v2" });
    await sweep(w.t);
    await teamTask(w, { updated_at: Date.now() + 10, review_verdict: { verdict: "approve", at: 1, by_conversation_id: conv } });
    await due(w.t);
    await sweep(w.t);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "task" });
    expect(await convOf(w.t, conv)).not.toBeNull();
  });

  test("a team task last written before the session began costs nothing to read", async () => {
    const w = await setup();
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 40; i++) await row(ctx, "tasks", { user_id: w.mate, team_id: w.team, workspace: `team:${w.team}`, short_id: `ct-old${i}`, title: "Old", status: "open", updated_at: 1, created_at: 1 }); });
    await Bun.sleep(5);
    const conv = await temporary(w, 3 * HOUR);
    await teamTask(w, { short_id: "ct-new", updated_at: Date.now() + 10 });
    const budget = { left: 3000 };
    const result = await check(w, conv, budget);
    expect(result.trace).toBeNull();
    // Under the 40 old tasks alone, so a read that lost its lower bound fails here.
    expect(3000 - budget.left).toBeLessThan(40);
  });
});

describe("a row routed to one team and readable by another", () => {
  // tasks.update moves team_id and leaves the workspace, which is what decides who can write (lib/access).
  const otherTeam = (w: World) => w.t.run((ctx: any) => ctx.db.insert("teams", { name: "Other", invite_code: "OTHER", created_at: 1 }));

  test("a verdict on a task its owner moved to a team the reviewer is not in is found", async () => {
    const w = await setup();
    const t = await token(w);
    const other = await otherTeam(w);
    const conv = await bare(w, { session_id: "sess-v3" });
    await Bun.sleep(5);
    await teamTask(w, { team_id: other });
    await w.t.mutation(api.tasks.update, { api_token: t, short_id: "ct-verdict", conversation_id: String(conv), review_verdict: "approve" } as any);
    await expect(mark(w, conv)).rejects.toThrow(/Something already points at this session \(task\)/);
  });

  test("a verdict on a task assigned to the person in a team they are not in is found", async () => {
    const w = await setup();
    const t = await token(w);
    const other = await otherTeam(w);
    const conv = await bare(w, { session_id: "sess-v4" });
    await Bun.sleep(5);
    await teamTask(w, { team_id: other, workspace: `team:${other}`, assignee: String(w.me) });
    await w.t.mutation(api.tasks.update, { api_token: t, short_id: "ct-verdict", conversation_id: String(conv), review_verdict: "approve" } as any);
    await expect(mark(w, conv)).rejects.toThrow(/Something already points at this session \(task\)/);
  });

  test("a plan and a doc of the reader's workspace are found the same way", async () => {
    const w = await setup();
    const other = await otherTeam(w);
    const conv = await bare(w, { session_id: "sess-p3" });
    const plan = await teamPlan(w, { team_id: other, entries: [{ type: "progress", timestamp: 1, content: "x", session_id: "sess-p3" }] });
    expect((await check(w, conv)).trace).toBe("plan");
    await w.t.run((ctx: any) => ctx.db.delete(plan));
    expect((await check(w, conv)).trace).toBeNull();
    await teamDoc(w, { team_id: other, updated_at: Date.now() + 10, entries: [{ type: "note", timestamp: 1, content: "x", session_id: "sess-p3" }] });
    expect((await check(w, conv)).trace).toBe("doc");
  });

  test("a task from before the workspace was stored is found", async () => {
    const w = await setup();
    const conv = await bare(w);
    await teamTask(w, { workspace: undefined, updated_at: Date.now() + 10, review_verdict: { verdict: "approve", at: 1, by_conversation_id: conv } });
    expect((await check(w, conv)).trace).toBe("task");
  });
});

// The row leaves the team after the session wrote to it. `marked: false` is a row from before the session carried the fact (named_outside).
describe.each([["written now", true], ["written before the session carried the fact", false]])("a row that moves after the write, %s", (_name, marked) => {
  const forget = (w: World, conv: any) => (marked ? null : w.t.run((ctx: any) => ctx.db.patch(conv, { named_outside: undefined })));
  const shared = (w: World) => w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.mate, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: 1, message_count: 1, status: "active", is_private: false, team_visibility: "full" }));
  const goPrivate = async (w: World, linked: any) => {
    await w.as(w.mate).mutation(api.conversations.setPrivacy, { conversation_id: linked, is_private: true });
    for (let i = 0; i < 3; i++) { await Bun.sleep(5); await w.t.finishInProgressScheduledFunctions(); }
  };

  test.each([
    ["plan", async (w: World, t: string, linked: any) => {
      const id = await teamPlan(w, { updated_at: 1, created_from_conversation_id: linked });
      await w.t.mutation(api.plans.addComment, { api_token: t, short_id: "pl-short1", content: "note", session_id: "sess-m" } as any);
      return id;
    }],
    ["doc", async (w: World, t: string, linked: any) => {
      const id = await teamDoc(w, { conversation_id: linked });
      await w.t.mutation(api.docs.addComment, { api_token: t, id, content: "note", session_id: "sess-m" } as any);
      return id;
    }],
    ["task", async (w: World, t: string, linked: any) => {
      const id = await teamTask(w, { created_from_conversation: linked });
      await w.t.mutation(api.tasks.update, { api_token: t, short_id: "ct-verdict", conversation_id: "sess-m", review_verdict: "approve" } as any);
      return id;
    }],
  ] as const)("a %s whose linked session its owner made private", async (reason, write) => {
    const w = await setup();
    const t = await token(w);
    const linked = await shared(w);
    const conv = await bare(w, { session_id: "sess-m" });
    await Bun.sleep(5);
    const id = await write(w, t, linked);
    await goPrivate(w, linked);
    expect((await w.t.run((ctx: any) => ctx.db.get(id))).workspace).toBe(`user:${w.mate}`);
    await forget(w, conv);
    await expect(mark(w, conv)).rejects.toThrow(`Something already points at this session (${reason})`);
  });

  test.each([["its id", "sess-b"], ["its short id", "abc1234"]])("a private huddle's board that admits the person by name, commented on with %s", async (_n, ref) => {
    const w = await setup();
    const t = await token(w);
    const conv = await bare(w, { session_id: "sess-b", short_id: "abc1234" });
    await Bun.sleep(5);
    const board = await teamDoc(w, { team_id: undefined, workspace: `user:${w.mate}`, doc_type: "board", readers: [w.me] });
    await w.t.mutation(api.docs.addComment, { api_token: t, id: board, content: "note", session_id: ref } as any);
    await forget(w, conv);
    await expect(mark(w, conv)).rejects.toThrow("Something already points at this session (doc)");
  });
});

describe("a session that wrote its id into a row nothing reads any more", () => {
  test("still counts after the person left the team, and after a task was given to someone else", async () => {
    const w = await setup();
    const t = await token(w);
    const other = await w.t.run((ctx: any) => ctx.db.insert("teams", { name: "Other", invite_code: "OTHER", created_at: 1 }));
    const membership = await w.t.run((ctx: any) => ctx.db.insert("team_memberships", { user_id: w.me, team_id: other, role: "member", joined_at: 1 }));
    const [left, unassigned] = [await bare(w, { session_id: "sess-l" }), await bare(w, { session_id: "sess-u" })];
    const plan = { team_id: other, workspace: `team:${other}` };
    await teamPlan(w, plan);
    await w.t.mutation(api.plans.addLogEntry, { api_token: t, short_id: "pl-short1", entry: "note", session_id: "sess-l" } as any);
    await w.t.run((ctx: any) => ctx.db.delete(membership));
    const task = await teamTask(w, { ...plan, assignee: String(w.me) });
    await w.t.mutation(api.tasks.update, { api_token: t, short_id: "ct-verdict", conversation_id: "sess-u", review_verdict: "approve" } as any);
    await w.t.run((ctx: any) => ctx.db.patch(task, { assignee: String(w.mate) }));
    await expect(mark(w, left)).rejects.toThrow("(plan)");
    await expect(mark(w, unassigned)).rejects.toThrow("(task)");
  });

  test("a short id marks only the person's own session, and turns a temporary one permanent", async () => {
    const w = await setup();
    const t = await token(w);
    const conv = await temporary(w, 0, { short_id: "abc1234" });
    const theirs = await bare(w, { user_id: w.mate, short_id: "abc1234" });
    const doc = await teamDoc(w);
    await w.t.mutation(api.docs.addComment, { api_token: t, id: doc, content: "note", session_id: "abc1234" } as any);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "doc" });
    expect((await convOf(w.t, conv))!.named_outside).toBe("doc");
    expect((await convOf(w.t, theirs))!.named_outside).toBeUndefined();
  });
});

describe("a doc entry written with the session's short id", () => {
  test("on a teammate's doc is found, through the real writer, and marking is refused", async () => {
    const w = await setup();
    const t = await token(w);
    const conv = await bare(w, { short_id: "abc1234", session_id: "sess-d1" });
    await Bun.sleep(5);
    const doc = await teamDoc(w);
    await w.t.mutation(api.docs.addComment, { api_token: t, id: doc, content: "a note", session_id: "abc1234" } as any);
    expect((await check(w, conv)).trace).toBe("doc");
    await expect(mark(w, conv)).rejects.toThrow(/Something already points at this session \(doc\)/);
  });

  test("on the person's own doc is found too", async () => {
    const w = await setup();
    const t = await token(w);
    const conv = await bare(w, { short_id: "abc1234", session_id: "sess-d2" });
    const doc = await teamDoc(w, { user_id: w.me, team_id: undefined, workspace: `user:${w.me}` });
    await w.t.mutation(api.docs.addComment, { api_token: t, id: doc, content: "a note", session_id: "abc1234" } as any);
    await expect(mark(w, conv)).rejects.toThrow(/Something already points at this session \(doc\)/);
  });
});

describe("a plan entry written with the session's short id", () => {
  test("is found, through the real writer, and marking is refused", async () => {
    const w = await setup();
    const t = await token(w);
    const conv = await bare(w, { short_id: "abc1234", session_id: "sess-s1" });
    await Bun.sleep(5);
    await teamPlan(w);
    await w.t.mutation(api.plans.addComment, { api_token: t, short_id: "pl-short1", content: "a note", session_id: "abc1234" } as any);
    expect(((await w.t.run((ctx: any) => ctx.db.query("plans").withIndex("by_short_id", (q: any) => q.eq("short_id", "pl-short1")).first())) as any).entries[0].session_id).toBe("abc1234");
    expect((await check(w, conv)).trace).toBe("plan");
    await expect(mark(w, conv)).rejects.toThrow(/Something already points at this session \(plan\)/);
  });

  test("is compared only with the entry's writer, never with a short id in a log", async () => {
    const w = await setup();
    const conv = await bare(w, { short_id: "abc1234" });
    const plan = await teamPlan(w, { progress_log: [{ session_id: "abc1234", at: 1 }], decision_log: [{ session_id: "abc1234", at: 1 }], entries: [{ type: "progress", timestamp: 1, content: "x", session_id: "other-session" }] });
    expect((await check(w, conv)).trace).toBeNull();
    await w.t.run((ctx: any) => ctx.db.patch(plan, { entries: [{ type: "progress", timestamp: 1, content: "x", session_id: "abc1234" }] }));
    expect((await check(w, conv)).trace).toBe("plan");
  });
});
