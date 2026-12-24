// The writes that tell the shepherd: each real path (a web comment, a tracker comment and its echo, a field change,
// a close and a reopen, a blocker finishing) reaches `note`, and the ones that must not wake it do not.
import { describe, expect, test } from "bun:test";
import { shepherdWorld, shepherdRow, taskShepherdApi, type ShepherdWorld } from "./taskShepherd.testkit";
import { api, internal } from "./_generated/api";
import { normalizeLinearIssue } from "./lib/issueMapping";
import { upsertComment } from "./lib/issueComments";
import { onUnblocked } from "./taskWaits";

async function shepherded() {
  const w = await shepherdWorld();
  await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
  return w;
}

/** Let the `note` a write scheduled run. */
async function settle(w: ShepherdWorld) {
  await new Promise((r) => setTimeout(r, 20));
  await w.t.finishInProgressScheduledFunctions();
}
const waits = async (w: ShepherdWorld) => ((await shepherdRow(w)).waits ?? []) as Array<{ reason: string; detail?: string }>;
const reasons = async (w: ShepherdWorld) => (await waits(w)).map((x) => x.reason);
const update = (w: ShepherdWorld, user: string, args: Record<string, unknown>) => w.as(user).mutation(api.tasks.webUpdate, { short_id: "ct-1", ...args } as any);

describe("a comment written in codecast", () => {
  test("a teammate's comment from the web waits, the owner's own does not", async () => {
    const w = await shepherded();
    await w.as(w.ids.owner).mutation(api.tasks.webAddComment, { short_id: "ct-1", text: "my own note" });
    await settle(w);
    expect(await waits(w)).toEqual([]);
    await w.as(w.ids.mate).mutation(api.tasks.webAddComment, { short_id: "ct-1", text: "Use queue B" });
    await settle(w);
    expect(await waits(w)).toMatchObject([{ reason: "comment", detail: "Bo" }]);
  });
});

describe("a comment from a tracker", () => {
  const github = (id: string, role: string, extra: Record<string, unknown> = {}) => ({ provider: "github", id, issue_id: "i1", body: `from ${id}`, author: "octo", author_login: "octo", author_id: "501", author_bot: false, author_role: role, created_at: Date.now() + 5, ...extra }) as any;
  const owned = async (w: ShepherdWorld) => w.t.run((ctx: any) => ctx.db.patch(w.ids.owner, { github_username: "ada-gh" }));

  test("a collaborator's comment waits, a stranger's is kept, and neither is told twice", async () => {
    const w = await shepherded();
    await owned(w);
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, github("c1", "COLLABORATOR")));
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, github("c2", "NONE", { author: "rando", author_login: "rando", author_id: "502" })));
    await settle(w);
    expect(await reasons(w)).toEqual(["comment"]);
    // The same delivery again (a webhook retry) adds nothing.
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, github("c1", "COLLABORATOR")));
    await settle(w);
    expect((await waits(w)).length).toBe(1);
  });

  test("an echo of a comment codecast pushed wakes nothing, and nor does the account's next comment", async () => {
    const w = await shepherded();
    await owned(w);
    // The owner's session wrote it in codecast; GitHub shows it back as written by the pushing account.
    await w.t.run((ctx: any) => ctx.db.insert("task_comments", { task_id: w.ids.task, author: "Ada", author_user_id: w.ids.owner, text: "Which queue?", comment_type: "note", created_at: Date.now() + 1 }));
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, github("c3", "COLLABORATOR", { body: "Which queue?", author_id: "777", author_login: "codecast-pusher" })));
    await settle(w);
    expect(await waits(w)).toEqual([]);
    expect((await shepherdRow(w)).own_ids).toContain("777");
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, github("c4", "COLLABORATOR", { body: "pushed again", author_id: "777", author_login: "codecast-pusher" })));
    await settle(w);
    expect(await waits(w)).toEqual([]);
  });

  test("a Linear comment first seen without an email is judged again when it comes back with one", async () => {
    const w = await shepherded();
    const linear = (extra: Record<string, unknown> = {}) => ({ provider: "linear", id: "lc1", issue_id: "i1", body: "from Bo", author: "Bo", author_id: "lu_1", author_bot: false, created_at: Date.now() + 5, ...extra }) as any;
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, linear()));
    await settle(w);
    expect(await waits(w)).toEqual([]);
    expect((await shepherdRow(w)).kept_why).toBe("unnamed");
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, linear({ author_email: "bo@example.test" })));
    await settle(w);
    expect(await reasons(w)).toEqual(["comment"]);
  });

  test("a comment codecast pushed, whose id was already linked, is learned from its echo", async () => {
    const w = await shepherded();
    await owned(w);
    await w.t.run((ctx: any) => ctx.db.insert("task_comments", { task_id: w.ids.task, author: "Ada", author_user_id: w.ids.owner, text: "linked", comment_type: "note", created_at: Date.now() + 1, external: { provider: "github", id: "c5" } }));
    await w.t.run((ctx: any) => upsertComment(ctx, w.ids.task, github("c5", "COLLABORATOR", { body: "linked", author_id: "888" })));
    await settle(w);
    expect(await waits(w)).toEqual([]);
    expect((await shepherdRow(w)).own_ids).toContain("888");
  });
});

describe("a change of the task", () => {
  test("a teammate's new title, description or assignee waits, one note each", async () => {
    const w = await shepherded();
    await update(w, w.ids.mate, { title: "Pick the right queue" });
    await update(w, w.ids.mate, { description: "Which of the two queues?" });
    await update(w, w.ids.mate, { assignee: String(w.ids.mate) });
    await settle(w);
    expect(await reasons(w)).toEqual(["edited", "edited", "assigned"]);
  });

  test("a label, a priority, or the owner's own edit wakes nothing", async () => {
    const w = await shepherded();
    await update(w, w.ids.mate, { labels: ["urgent"], priority: "high" });
    await update(w, w.ids.owner, { title: "My own title" });
    await settle(w);
    expect(await waits(w)).toEqual([]);
  });

  test("done releases it, a teammate's reopen brings it back and waits", async () => {
    const w = await shepherded();
    await update(w, w.ids.owner, { status: "done" });
    await settle(w);
    expect(await shepherdRow(w)).toMatchObject({ enabled: false, off_reason: "done" });
    await update(w, w.ids.mate, { status: "open" });
    await settle(w);
    expect(await shepherdRow(w)).toMatchObject({ enabled: true });
    expect(await reasons(w)).toEqual(["reopened"]);
  });

  test("the last blocker finishing waits", async () => {
    const w = await shepherded();
    await w.t.run(async (ctx: any) => onUnblocked(ctx, await ctx.db.get(w.ids.task), "ct-9 is done"));
    await settle(w);
    expect(await reasons(w)).toContain("unblocked");
  });
});

describe("a change made in a tracker", () => {
  async function linked() {
    const w = await shepherdWorld();
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { external: { provider: "linear", id: "issue_uuid_1", identifier: "LIN-1", url: "https://linear.app/acme/issue/LIN-1/x", team_id: "tm", team_key: "LIN", remote_updated_at: 1000, synced_at: 1000 } }));
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
    return w;
  }
  const issue = (over: Record<string, unknown>, opts: Record<string, unknown> = {}) =>
    normalizeLinearIssue({ id: "issue_uuid_1", identifier: "LIN-1", number: 1, url: "https://linear.app/acme/issue/LIN-1/x", title: "Pick a queue", description: "Which queue?", priority: 0, state: { id: "s", name: "Todo", type: "unstarted" }, team: { id: "tm", key: "LIN" }, labels: [], createdAt: "2026-09-01T10:00:00.000Z", updatedAt: new Date(Date.now() + 60_000).toISOString(), ...over }, opts as any);
  const apply = (w: ShepherdWorld, i: unknown) => w.t.mutation((internal as any).issueSync.applyRemote, { issue: i });

  test("a person's retitle wakes it, a named bot's does not, one that names nobody does", async () => {
    const w = await linked();
    await apply(w, issue({ title: "Renamed by a person" }, { actor: "Zoe" }));
    await settle(w);
    expect(await reasons(w)).toEqual(["edited"]);
    await apply(w, issue({ title: "Renamed by a bot", updatedAt: new Date(Date.now() + 120_000).toISOString() }, { actor: "Zap", actor_bot: true }));
    await settle(w);
    expect((await waits(w)).length).toBe(1);
    await apply(w, issue({ description: "Said by nobody", updatedAt: new Date(Date.now() + 180_000).toISOString() }));
    await settle(w);
    expect(await reasons(w)).toEqual(["edited", "edited"]);
  });

  test("a label or a priority from the tracker wakes nothing", async () => {
    const w = await linked();
    await apply(w, issue({ priority: 1, labels: [{ id: "l", name: "bug" }] }, { actor: "Zoe" }));
    await settle(w);
    expect(await waits(w)).toEqual([]);
  });
});
