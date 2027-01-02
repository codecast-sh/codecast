// A small world for the task shepherd's suites: an owner with a session, a teammate who can open the task, a
// stranger who cannot, and one team task. Every row is made up.

import { setDefaultTimeout } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

export const taskShepherdApi = (api as any).taskShepherd;
export const taskShepherdInternal = (internal as any).taskShepherd;

export async function shepherdWorld() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx: any) => {
    const owner = await ctx.db.insert("users", { name: "Ada", email: "ada@example.test" });
    const mate = await ctx.db.insert("users", { name: "Bo", email: "bo@example.test" });
    const stranger = await ctx.db.insert("users", { name: "Cy", email: "cy@example.test" });
    const bot = await ctx.db.insert("users", { name: "Robo", email: "robo@example.test", is_bot: true });
    const team = await ctx.db.insert("teams", { name: "Crew", invite_code: "CREW1234", created_at: now });
    for (const u of [owner, mate, bot]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: now });
    const task = await ctx.db.insert("tasks", { user_id: owner, team_id: team, workspace: `team:${team}`, short_id: "ct-1", title: "Pick a queue", description: "Which queue?", status: "open", task_type: "task", priority: "medium", source: "human", created_at: now - 10_000, updated_at: now - 10_000 });
    const session = await ctx.db.insert("conversations", { user_id: owner, title: "Queue work", status: "active", session_id: "queue-session", agent_type: "claude_code", created_at: now - 10_000, updated_at: now - 10_000 });
    const otherSession = await ctx.db.insert("conversations", { user_id: mate, title: "Bo's work", status: "active", session_id: "bo-session", agent_type: "claude_code", created_at: now - 10_000, updated_at: now - 10_000 });
    return { owner, mate, stranger, bot, team, task, session, otherSession };
  });
  const as = (user: string) => t.withIdentity({ subject: `${user}|session` });
  return { t, ids, as, now };
}

export type ShepherdWorld = Awaited<ReturnType<typeof shepherdWorld>>;

/**
 * A comment on the task, as the stored row. It is a stored row on purpose: the tests choose its time, its provider
 * fields and who it was delivered to, and none of the stamps or hooks insertTaskComment adds may run beside it.
 */
export async function addComment(w: ShepherdWorld, fields: Record<string, unknown>) {
  const table = "task_comments";
  // convex-test stamps a row with the integer clock, so a comment written in the same millisecond as a message went out
  // ties with it. A real _creationTime has a fraction and never ties: a comment here arrives a moment after what came before.
  await new Promise((r) => setTimeout(r, 2));
  return await w.t.run((ctx: any) =>
    ctx.db.insert(table, { task_id: w.ids.task, author: "someone", text: "an answer", comment_type: "note", created_at: Date.now() + 1, ...fields }));
}

export const shepherdRow = (w: ShepherdWorld) =>
  w.t.run((ctx: any) => ctx.db.query("task_shepherds").withIndex("by_task", (q: any) => q.eq("task_id", w.ids.task)).first());

export const triggers = (w: ShepherdWorld) =>
  w.t.run((ctx: any) => ctx.db.query("agent_tasks").collect()).then((rows) => (rows as any[]).filter((r) => r.event_filter?.event_type === "task_shepherd"));

/** Let what the writes scheduled (a note, a trigger's news) run. */
export async function settleScheduled(w: ShepherdWorld) {
  await new Promise((r) => setTimeout(r, 20));
  await w.t.finishInProgressScheduledFunctions();
}

/** A CLI token for a user of the world. */
export async function tokenFor(w: ShepherdWorld, user: string, token: string) {
  const { hashToken } = await import("./apiTokens");
  await w.t.run(async (ctx: any) => ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(token), name: "cli", created_at: Date.now(), last_used_at: Date.now() }));
}
