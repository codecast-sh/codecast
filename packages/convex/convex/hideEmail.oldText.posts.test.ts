// Text posted from inside a session before its owner hid her address. Such a post carries no author id: a task comment and a
// reply were stored under the name of the account the session ran under, which for a person with no name was the part before the
// @, or the whole address. Its session tells whose words it holds, whether or not the reader may open the session. The name of a
// role, a run or codecast is stored next to the account it ran under, and stays the role's.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { hideWorld, MIA } from "./hideEmail.testkit";

setDefaultTimeout(60_000);
const LEAK = /mia\.cole/i;
const TOKEN = "p".repeat(64);
const WRITTEN = [MIA, "mia.cole"];

/** Mia's private session posted twice on a task, a project and its update. `handedOver`: Max runs the session now, she wrote in it. */
async function world(hide: boolean, handedOver = false) {
  const w = await hideWorld(false);
  const ids = await w.t.run(async (ctx: any) => {
    await ctx.db.patch(w.mia, { name: "Mia" });
    await ctx.db.insert("api_tokens", { user_id: w.max, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: 1 } as any);
    const at = Date.now() - 1_000;
    const scope = { team_id: w.team, workspace: `team:${w.team}` };
    const session = await ctx.db.insert("conversations", { user_id: handedOver ? w.max : w.mia, ...(handedOver ? { author_user_id: w.mia } : {}), session_id: "s-mia", short_id: "smia001", agent_type: "claude_code", started_at: 1, updated_at: at, message_count: 1, is_private: true, status: "active" });
    const project = await ctx.db.insert("projects", { ...scope, user_id: w.ada, title: "P", short_id: "pr-1", status: "active", created_at: 1, updated_at: 1 });
    const task = await ctx.db.insert("tasks", { ...scope, project_id: project, user_id: w.max, creator_user_id: w.max, title: "T", short_id: "ct-1", task_type: "task", priority: "medium", source: "human", status: "open", share_token: "tok-0001-task", created_at: 1, updated_at: 1 });
    for (const [i, author] of WRITTEN.entries()) {
      await ctx.db.insert("task_comments", { task_id: task, author, conversation_id: session, text: `c${i}`, comment_type: "note", created_at: at + i });
      const update = await ctx.db.insert("project_updates", { project_id: project, short_id: `pu-${i}`, user_id: w.mia, author, author_kind: "agent", conversation_id: session, kind: "digest", body: `u${i}`, created_at: at + i, updated_at: at + i });
      await ctx.db.insert("project_update_comments", { update_id: update, project_id: project, author, author_kind: "agent", conversation_id: session, text: `r${i}`, created_at: at + i });
    }
    await ctx.db.insert("thread_reads", { user_id: w.max, kind: "task", root_key: String(task), task_id: task, team_id: w.team, last_activity_at: at + 1, last_read_at: 0, updated_at: at + 1 });
    await ctx.db.insert("task_comments", { task_id: task, author: "Max", author_user_id: w.max, text: "mine", comment_type: "note", created_at: 5 });
    return { session, project, task };
  });
  if (hide) await w.as(w.mia).mutation(api.users.updatePrivacySettings, { hide_email: true });
  return { ...w, ...ids, max$: w.as(w.max) };
}
/** Mia is no longer on the team, so only a row's own account or session can still tell her by name. */
const leaves = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx: any) => { for (const m of await ctx.db.query("team_memberships").collect()) if (m.user_id === w.mia) await ctx.db.delete(m._id); });
const authorsOf = (list: any[]) => list.map((x) => x.author).filter((a) => a !== "Max");

for (const hide of [true, false]) {
  const read = hide ? ["Mia", "Mia"] : WRITTEN;
  describe(hide ? "she hides her address" : "she hides nothing", () => {
    test("a task's comments, on its page, in its detail and in the Threads list", async () => {
      const w = await world(hide);
      const page: any = await w.max$.query(api.tasks.webGet, { short_id: "ct-1" });
      const detail: any = await w.max$.query(api.taskMining.webGetTaskDetail, { id: "ct-1" });
      const threads: any = await w.max$.query(api.threads.listMine, {});
      const thread = threads.payload?.tasks?.[0] ?? threads.tasks?.[0];
      for (const t of [page, detail, thread]) {
        expect(authorsOf(t.comments)).toEqual(read);
        // The reader may not open her session, and is not told which it is.
        expect(t.comments.every((c: any) => c.conversation_id === undefined)).toBe(true);
      }
      const rows: any = await w.max$.query(api.threads.listMineRows, {});
      expect(JSON.stringify(rows)).toContain(hide ? '"author_name":"Mia"' : '"author_name":"mia.cole"');
      if (hide) for (const a of [page, detail, threads, rows]) expect(JSON.stringify(a)).not.toMatch(LEAK);
    });

    test("an agent's updates and replies, on the project, in its timeline and in the feed", async () => {
      const w = await world(hide);
      const list: any[] = [...(await w.max$.query(api.projectUpdates.webList, { project_id: w.project }) as any[])].reverse();
      expect(authorsOf(list)).toEqual(read);
      expect(list.flatMap((u) => authorsOf(u.comments))).toEqual(read);
      const timeline: any[] = await w.max$.query(api.projectUpdates.webTimeline, { project_id: w.project }) as any;
      const feed: any = await w.max$.query(api.org.scopeFeed, { scope: { project_ids: [w.project], plan_ids: [] }, team_id: w.team, kinds: ["update"] });
      const said = feed.rows.filter((r: any) => r.kind === "update").map((r: any) => r.actor.name).sort();
      expect(said).toEqual([...read].sort());
      if (hide) for (const a of [list, timeline, feed]) expect(JSON.stringify(a)).not.toMatch(LEAK);
    });

    test("a task's share link", async () => {
      const w = await world(hide);
      const shared: any = await w.t.query(api.publicShare.getSharedTask, { share_token: "tok-0001-task" });
      expect(authorsOf(shared.comments)).toEqual(hide ? ["Mia", "Mia"] : ["A teammate", "mia.cole"]);
    });
  });
}

test("a session that was handed over still tells who wrote in it", async () => {
  const w = await world(true, true);
  await leaves(w);
  const page: any = await w.max$.query(api.tasks.webGet, { short_id: "ct-1" });
  expect(authorsOf(page.comments)).toEqual(["Mia", "Mia"]);
});

test("a role's, a run's and codecast's own notes keep their names, stored next to the account of a person who hides", async () => {
  const w = await world(true);
  const names = ["codecast", "line", "Release Captain", "release-flow", "Mia Cole"];
  await w.t.run(async (ctx: any) => {
    for (const c of await ctx.db.query("task_comments").collect()) await ctx.db.delete(c._id);
    for (const [i, author] of names.entries()) await ctx.db.insert("task_comments", { task_id: w.task, author, author_user_id: w.mia, text: `n${i}`, comment_type: "note", created_at: 10 + i });
  });
  const page: any = await w.max$.query(api.tasks.webGet, { short_id: "ct-1" });
  expect(authorsOf(page.comments)).toEqual(names);
});

test("a whole address with no account and no session is told by its text: a member by name, anybody else who hides by the neutral word", async () => {
  const w = await world(true);
  await w.t.run(async (ctx: any) => {
    for (const c of await ctx.db.query("task_comments").collect()) await ctx.db.delete(c._id);
    await ctx.db.insert("users", { name: "Fay", email: "fay.former@example.dev", hide_email: true });
    for (const [i, author] of [MIA, "fay.former@example.dev", "max.viewer@example.dev"].entries()) await ctx.db.insert("task_comments", { task_id: w.task, author, text: `n${i}`, comment_type: "note", created_at: 10 + i });
  });
  const page: any = await w.max$.query(api.tasks.webGet, { short_id: "ct-1" });
  expect(authorsOf(page.comments)).toEqual(["Mia", "Teammate", "max.viewer@example.dev"]);
});

test("the shared log a session is handed names its writers without the address", async () => {
  const w = await world(true);
  await w.t.run(async (ctx: any) => {
    const plan = await ctx.db.insert("plans", { team_id: w.team, workspace: `team:${w.team}`, user_id: w.ada, short_id: "pl-1", title: "Pl", status: "active", source: "human", task_ids: [], messaging_policy: "shared-log", created_at: 1, updated_at: 1,
      entries: WRITTEN.map((author, i) => ({ type: "discovery", timestamp: 10 + i, content: `f${i}`, author })) });
    await ctx.db.insert("conversations", { user_id: w.max, session_id: "s-max", short_id: "smax001", agent_type: "claude_code", started_at: 1, updated_at: 1, message_count: 1, is_private: true, status: "active", active_plan_id: plan });
  });
  const log: any = await w.t.mutation(api.planLog.unread, { api_token: TOKEN, session_id: "s-max" });
  expect(authorsOf(log.entries)).toEqual(["Mia", "Mia"]);
});

test("an agent's update whose session is gone is named from the account it came from", async () => {
  const w = await world(true);
  await w.t.run((ctx: any) => ctx.db.delete(w.session));
  const list: any = await w.max$.query(api.projectUpdates.webList, { project_id: w.project });
  expect(authorsOf(list)).toEqual(["Mia", "Mia"]);
  // Its reply and a task's comment have the stored text alone, read against the project's and the task's people.
  expect(list.flatMap((u: any) => authorsOf(u.comments))).toEqual(["Mia", "Mia"]);
  const page: any = await w.max$.query(api.tasks.webGet, { short_id: "ct-1" });
  expect(authorsOf(page.comments)).toEqual(["Mia", "Mia"]);
});

test("the same after she left the team: the update by its account, its reply and a comment by the neutral word", async () => {
  const w = await world(true);
  await leaves(w);
  await w.t.run((ctx: any) => ctx.db.delete(w.session));
  const list: any = await w.max$.query(api.projectUpdates.webList, { project_id: w.project });
  expect(authorsOf(list)).toEqual(["Mia", "Mia"]);
  expect(list.flatMap((u: any) => authorsOf(u.comments))).toEqual(["Teammate", "Teammate"]);
  const page: any = await w.max$.query(api.tasks.webGet, { short_id: "ct-1" });
  expect(authorsOf(page.comments)).toEqual(["Teammate", "Teammate"]);
});

test("a comment posted from a session somebody else runs is told by its text, for the people of the task alone", async () => {
  const w = await world(true);
  await w.t.run(async (ctx: any) => {
    await ctx.db.patch(w.session, { user_id: w.ada });
    await ctx.db.insert("users", { name: "Someone", email: "release-flow@elsewhere.dev", hide_email: true });
    await ctx.db.insert("task_comments", { task_id: w.task, author: "release-flow", conversation_id: w.session, text: "Blocked", comment_type: "note", created_at: Date.now() });
    await ctx.db.insert("task_comments", { task_id: w.task, author: "release-flow", text: "Unblocked", comment_type: "note", created_at: Date.now() + 1 });
  });
  const page: any = await w.max$.query(api.tasks.webGet, { short_id: "ct-1" });
  expect(authorsOf(page.comments)).toEqual(["Mia", "Mia", "release-flow", "release-flow"]);
});

test("the copy an outside tracker's stamp keeps of the author reads the same", async () => {
  const w = await world(true);
  await w.t.run(async (ctx: any) => { for (const c of await ctx.db.query("task_comments").collect()) if (c.author !== "Max") await ctx.db.patch(c._id, { external: { provider: "linear", id: "x1", author: c.author } }); });
  const page: any = await w.max$.query(api.tasks.webGet, { short_id: "ct-1" });
  expect(page.comments.filter((c: any) => c.external).map((c: any) => c.external.author)).toEqual(["Mia", "Mia"]);
});

describe("the lines of a plan, told by their text alone", () => {
  const lines = async (w: Awaited<ReturnType<typeof world>>, authors: string[], session_id?: string) => {
    const plan = await w.t.run((ctx: any) => ctx.db.insert("plans", { team_id: w.team, workspace: `team:${w.team}`, user_id: w.ada, short_id: "pl-9", title: "Pl", status: "active", source: "human", task_ids: [], created_at: 1, updated_at: 1,
      entries: authors.map((author, i) => ({ type: "note", timestamp: 10 + i, content: `l${i}`, author, ...(session_id ? { session_id } : {}) })) }));
    return { plan, read: async () => authorsOf((await w.max$.query(api.plans.webGet, { short_id: "pl-9" }) as any).entries) };
  };

  test("in every list of plans, not only on the plan's page", async () => {
    const w = await world(true);
    await lines(w, WRITTEN);
    const lists: any[][] = [
      await w.max$.query(api.plans.webList, { workspace: "team", team_id: w.team }) as any,
      await w.max$.query(api.plans.webTeamList, { workspace: "team", team_id: w.team }) as any,
      await w.t.query(api.plans.list, { api_token: TOKEN, workspace: "team", team_id: w.team }) as any,
    ];
    for (const list of lists) {
      expect(authorsOf(list.find((p) => p.short_id === "pl-9")?.entries ?? [])).toEqual(["Mia", "Mia"]);
      expect(JSON.stringify(list)).not.toMatch(LEAK);
    }
  });

  test("the owner of a plan with no team is named in it", async () => {
    const w = await world(true);
    await w.t.run((ctx: any) => ctx.db.insert("plans", { workspace: `user:${w.mia}`, user_id: w.mia, short_id: "pl-8", title: "Pl", status: "active", source: "human", task_ids: [], created_at: 1, updated_at: 1, share_token: "tok-0001-plan-own", entries: [{ type: "note", timestamp: 1, content: "l", author: "mia.cole" }] }));
    const shared: any = await w.t.query(api.plans.getShared, { share_token: "tok-0001-plan-own" });
    expect(authorsOf(shared.comments)).toEqual(["Mia"]);
  });

  test("a former member who hides reads as the neutral word, in full and by the part before the @", async () => {
    const w = await world(true);
    await w.t.run((ctx: any) => ctx.db.insert("users", { name: "Fay", email: "fay.former@example.dev", hide_email: true }));
    expect(await (await lines(w, ["fay.former@example.dev", "fay.former", "fay.form"])).read()).toEqual(["Teammate", "Teammate", "fay.form"]);
  });

  test("a member who hides nothing keeps a login or a part before the @ that somebody who hides has too", async () => {
    const w = await world(true);
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.max, { github_username: "mia.cole" });
      await ctx.db.insert("users", { name: "Other", email: "max.viewer@elsewhere.dev", hide_email: true });
    });
    expect(await (await lines(w, ["mia.cole", "max.viewer", MIA])).read()).toEqual(["mia.cole", "max.viewer", "Mia"]);
  });

  test("an address written in capitals or with a full-width @ is still hers", async () => {
    const w = await world(true);
    await w.t.run((ctx: any) => ctx.db.insert("users", { name: "Fay", email: "fay.former@example.dev", hide_email: true }));
    expect(await (await lines(w, ["Fay.Former@Example.dev", "fay.former＠example.dev", "FAY.FORMER", "Mia.Cole@example.dev"])).read()).toEqual(["Teammate", "Teammate", "Teammate", "Mia"]);
  });

  test("a role's or a run's line keeps its word when somebody who hides has it before the @", async () => {
    const w = await world(true);
    const { standing, primary } = await w.t.run(async (ctx: any) => {
      const quinn = await ctx.db.insert("users", { name: "Quinn", email: "reviewer@example.dev", hide_email: true });
      await ctx.db.insert("team_memberships", { user_id: quinn, team_id: w.team, role: "member", joined_at: 1, visibility: "full" });
      const role = await ctx.db.insert("org_roles", { team_id: w.team, name: "reviewer", handle: "reviewer", status: "active", created_by: w.ada, created_at: 1, updated_at: 1 } as any);
      const base = { user_id: w.max, agent_type: "claude_code", started_at: 1, updated_at: 1, message_count: 1, is_private: true, status: "active" };
      await ctx.db.insert("conversations", { ...base, session_id: "s-role", standing_role_id: role });
      return { standing: "s-role", primary: String(await ctx.db.insert("conversations", { ...base, session_id: "s-run", is_workflow_primary: true })) };
    });
    expect(await (await lines(w, ["reviewer"], standing)).read()).toEqual(["reviewer"]);
    await w.t.run(async (ctx: any) => { for (const p of await ctx.db.query("plans").collect()) await ctx.db.delete(p._id); });
    expect(await (await lines(w, ["reviewer"], primary)).read()).toEqual(["reviewer"]);
    await w.t.run(async (ctx: any) => { for (const p of await ctx.db.query("plans").collect()) await ctx.db.delete(p._id); });
    const mixed = await lines(w, ["reviewer", "reviewer"], standing);
    await w.t.run(async (ctx: any) => { const p = await ctx.db.get(mixed.plan); await ctx.db.patch(p._id, { entries: p.entries.map((e: any, i: number) => (i ? { ...e, session_id: undefined } : e)) }); });
    expect(await mixed.read()).toEqual(["reviewer", "Quinn"]);
  });

  test("a name a member goes by is left when only a stranger who hides has it before the @", async () => {
    const w = await world(true);
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.max, { name: "alex", github_username: "alexk" });
      await ctx.db.insert("users", { name: "Someone", email: "alex@elsewhere.dev", hide_email: true });
    });
    expect(await (await lines(w, ["alex"])).read()).toEqual(["alex"]);
  });
});

test("codecast's own words are never looked up, whoever has such an address", async () => {
  const w = await world(true);
  await w.t.run(async (ctx: any) => {
    const lina = await ctx.db.insert("users", { name: "Lina", email: "line@example.dev", hide_email: true });
    await ctx.db.insert("team_memberships", { user_id: lina, team_id: w.team, role: "member", joined_at: 1, visibility: "full" });
    for (const c of await ctx.db.query("task_comments").collect()) await ctx.db.delete(c._id);
    await ctx.db.insert("task_comments", { task_id: w.task, author: "line", conversation_id: w.session, text: "n", comment_type: "note", created_at: 10 });
  });
  const read = async () => authorsOf((await w.max$.query(api.tasks.webGet, { short_id: "ct-1" }) as any).comments);
  expect(await read()).toEqual(["line"]);
  await w.t.run((ctx: any) => ctx.db.delete(w.session));
  expect(await read()).toEqual(["line"]);
});
