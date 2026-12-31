import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { row, setup } from "./temporarySessions.testkit";
import { hashToken } from "./apiTokens";
import { canAccessTask } from "./lib/access";
import { patchConversationVisibility } from "./lib/conversationVisibility";

// A task or a plan's doc reaches the team only when the task or plan itself does.

async function world(work: "task" | "plan", fields: (w: { me: any; team: any; session: any }) => any) {
  const w = await setup();
  const { session, item } = await w.t.run(async (ctx: any) => {
    const session = await ctx.db.insert("conversations", {
      user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: "s1", project_path: "/work/acme", started_at: 1, updated_at: Date.now(),
      message_count: 3, status: "active", is_private: true, team_visibility: "private", title: "Session",
    });
    const item = await row(ctx, `${work}s`, { user_id: w.me, title: "Quietwork", status: work === "task" ? "open" : "active", short_id: "x-1", ...fields({ ...w, session }) });
    return { session, item };
  });
  const me = w.as(w.me);
  return {
    ...w, session, item, me_: me,
    link: () => me.mutation(api.dispatch.dispatch, { action: "linkConversation", args: ["task", item, session] }),
    share: () => me.mutation(api.conversations.setTeamVisibility, { conversation_id: session, team_visibility: "full" }),
    hide: () => me.mutation(api.conversations.setPrivacy, { conversation_id: session, is_private: true }),
    sweep: () => w.t.mutation(internal.teamScopeSweep.sweepPage, { table: "tasks", apply: true }),
    key: async (id: any) => (await w.t.run((ctx: any) => ctx.db.get(id))).workspace as string,
  };
}

describe("a session listed on a task", () => {
  test("does not take a personal task into the team", async () => {
    const w = await world("task", ({ me }) => ({ workspace: `user:${me}` }));
    await w.link();
    await w.share();
    expect(await w.key(w.item)).toBe(`user:${w.me}`);
    await w.sweep();
    expect(await w.key(w.item)).toBe(`user:${w.me}`);
  });

  test("does not take a team's task into another team", async () => {
    const w = await world("task", ({ team }) => ({ team_id: team, workspace: `team:${team}` }));
    await w.t.run(async (ctx: any) => {
      const second = await ctx.db.insert("teams", { name: "Beta", invite_code: "BETA", created_at: 1 });
      await ctx.db.insert("team_memberships", { user_id: w.me, team_id: second, role: "admin", joined_at: 1 });
      await ctx.db.patch(w.session, { team_id: second });
    });
    await w.link();
    await w.share();
    await w.sweep();
    expect(await w.key(w.item)).toBe(`team:${w.team}`);
    // One that had already moved there goes back to its owner.
    await w.t.run(async (ctx: any) => ctx.db.patch(w.item, { workspace: `team:${(await ctx.db.get(w.session)).team_id}` }));
    await w.sweep();
    expect(await w.key(w.item)).toBe(`user:${w.me}`);
    const kept = await w.t.run((ctx: any) => ctx.db.query("replaced_workspace_keys").collect());
    expect(kept.map((r: any) => [r.user_id, r.row_table, r.row_id])).toEqual([[w.me, "tasks", w.item]]);
  });

  test("leaves a task that joined its team there only while it stays in that team", async () => {
    for (const by of ["recompute", "sweep"]) {
      const w = await world("task", ({ team }) => ({ workspace: `team:${team}` }));
      await w.link();
      await w.share();
      await w.sweep();
      expect(await w.key(w.item)).toBe(`team:${w.team}`);
      const third = await w.t.run(async (ctx: any) => {
        const third = await ctx.db.insert("teams", { name: "Beta", invite_code: "BETA", created_at: 1 });
        await ctx.db.insert("team_memberships", { user_id: w.me, team_id: third, role: "admin", joined_at: 1 });
        const conv = await ctx.db.get(w.session);
        if (by === "recompute") await patchConversationVisibility(ctx, conv, { team_id: third });
        else await ctx.db.patch(w.session, { team_id: third });
        return third;
      });
      if (by === "sweep") await w.sweep();
      expect(third).not.toBe(w.team);
      expect(await w.key(w.item)).toBe(`user:${w.me}`);
      const task = await w.t.run((ctx: any) => ctx.db.get(w.item));
      expect(await w.t.run((ctx: any) => canAccessTask(ctx, w.mate, task))).toBe(false);
      const kept = await w.t.run((ctx: any) => ctx.db.query("replaced_workspace_keys").collect());
      expect(kept.map((r: any) => [r.user_id, r.row_id, r.workspace])).toEqual([[w.me, w.item, `team:${w.team}`]]);
    }
  });

  test("still decides for a task of the team", async () => {
    const w = await world("task", ({ team }) => ({ team_id: team, workspace: `team:${team}` }));
    await w.link();
    await w.share();
    expect(await w.key(w.item)).toBe(`team:${w.team}`);
    await w.hide();
    expect(await w.key(w.item)).toBe(`user:${w.me}`);
    await w.share();
    expect(await w.key(w.item)).toBe(`team:${w.team}`);
  });

  test("the session a personal task was made in still shares it", async () => {
    const w = await world("task", ({ me, session }) => ({ workspace: `user:${me}`, created_from_conversation: session }));
    await w.share();
    expect(await w.key(w.item)).toBe(`team:${w.team}`);
  });
});

describe("the doc made for a plan", () => {
  const body = (w: any, token: string, text: string, base?: string) => w.t.mutation(api.plans.update, { api_token: token, short_id: "x-1", body: text, ...(base ? { base } : {}) });
  const tokens = (w: any) => w.t.run(async (ctx: any) => {
    for (const [u, k] of [[w.me, "a_cli"], [w.mate, "b_cli"]]) await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(k), name: "cli", created_at: 1, last_used_at: Date.now() });
  });
  const reads = async (w: any, who: any, id: any) => !!(await w.as(who).query(api.docs.webGet, { id }));

  for (const path of ["opened", "written"] as const) {
    test(`has the plan's readers, and keeps them when its session is shared and hidden: ${path}`, async () => {
      const w = await world("plan", ({ me, team, session }) => ({ team_id: team, workspace: `user:${me}`, created_from_conversation_id: session }));
      await tokens(w);
      const ensure = () => w.me_.mutation(api.plans.ensureDoc, { plan_id: w.item });
      const made = path === "opened" ? null : await body(w, "a_cli", "First");
      const { doc_id } = await ensure();
      const both = async () => [await w.key(w.item), await w.key(doc_id), await reads(w, w.mate, doc_id)];
      expect(await both()).toEqual([`user:${w.me}`, `user:${w.me}`, false]);
      // Its owner goes on working with it in every state.
      const work = async () => { await ensure(); await w.me_.mutation(api.plans.webUpdate, { short_id: "x-1", title: "Quietwork" }); };
      await work();
      await w.share();
      expect(await both()).toEqual([`team:${w.team}`, `team:${w.team}`, true]);
      await work();
      await w.hide();
      expect(await both()).toEqual([`user:${w.me}`, `user:${w.me}`, false]);
      await work();
      if (made) await body(w, "a_cli", "Second", (await body(w, "a_cli", "First", made.doc_revision)).doc_revision);
    });
  }

  test("made with the plan follows it too, whoever shares or hides the session it came from", async () => {
    for (const shared of [true, false]) {
      const w = await world("task", ({ me }) => ({ workspace: `user:${me}` }));
      await tokens(w);
      if (shared) await w.share();
      const { id, doc_id } = await w.me_.mutation(api.plans.create, { api_token: "a_cli", title: "Quietplan", body: "Body", conversation_id: "s1" });
      const both = async () => [await w.key(id), await w.key(doc_id), await reads(w, w.mate, doc_id)];
      const team = [`team:${w.team}`, `team:${w.team}`, true], owner = [`user:${w.me}`, `user:${w.me}`, false];
      expect(await both()).toEqual(shared ? team : owner);
      if (!shared) {
        await w.share();
        expect(await both()).toEqual(team);
        expect(await w.as(w.mate).mutation(api.plans.ensureDoc, { plan_id: id as any })).toEqual({ doc_id, created: false } as any);
      }
      await w.hide();
      expect(await both()).toEqual(owner);
    }
  });

  for (const shared of [true, false]) {
    test(`stays its owner's when they filed the plan as personal: session ${shared ? "shared before" : "shared later"}`, async () => {
      const w = await world("task", ({ me }) => ({ workspace: `user:${me}` }));
      await tokens(w);
      if (shared) await w.share();
      const { doc_id } = await w.me_.mutation(api.plans.create, { api_token: "a_cli", title: "Quietplan", body: "Body", conversation_id: "s1", workspace: "personal" });
      if (shared) await w.hide();
      await w.share();
      await w.t.mutation(internal.teamScopeSweep.sweepPage, { table: "docs", apply: true });
      expect(await w.key(doc_id)).toBe(`user:${w.me}`);
      expect(await reads(w, w.mate, doc_id)).toBe(false);
    });
  }

  for (const path of ["opened", "written"] as const) {
    test(`stays its owner's for an older plan that is personal while the team sees its session: ${path}`, async () => {
      const w = await world("plan", ({ me, session }) => ({ workspace: `user:${me}`, created_from_conversation_id: session }));
      await tokens(w);
      await w.t.run((ctx: any) => ctx.db.patch(w.session, { is_private: false, team_visibility: "full" }));
      const { doc_id } = path === "written" ? await body(w, "a_cli", "Body") : await w.me_.mutation(api.plans.ensureDoc, { plan_id: w.item });
      await w.hide();
      await w.share();
      expect(await w.key(doc_id)).toBe(`user:${w.me}`);
      expect(await reads(w, w.mate, doc_id)).toBe(false);
      // Its owner still opens and writes it.
      expect(await w.me_.mutation(api.plans.ensureDoc, { plan_id: w.item })).toMatchObject({ doc_id });
    });
  }

  test("written by a teammate for a plan the team reads without its tag stays the team's", async () => {
    const w = await world("plan", ({ team, session }) => ({ workspace: `team:${team}`, created_from_conversation_id: session }));
    await tokens(w);
    const { doc_id } = await body(w, "b_cli", "From the mate");
    const mates = await w.t.run((ctx: any) => ctx.db.insert("conversations", {
      user_id: w.mate, team_id: w.team, agent_type: "claude_code", session_id: "s2", project_path: "/work/acme", started_at: 1, updated_at: Date.now(),
      message_count: 1, status: "active", is_private: true, team_visibility: "private", title: "The mate's",
    }));
    await w.as(w.mate).mutation(api.dispatch.dispatch, { action: "linkConversation", args: ["doc", doc_id, mates] });
    await w.t.mutation(internal.teamScopeSweep.sweepPage, { table: "docs", apply: true });
    expect(await w.key(doc_id)).toBe(`team:${w.team}`);
    expect(await reads(w, w.me, doc_id)).toBe(true);
  });

  test("written by a teammate stays readable to the plan's owner when the session is hidden", async () => {
    const w = await world("plan", ({ team, session }) => ({ team_id: team, workspace: `team:${team}`, created_from_conversation_id: session }));
    await tokens(w);
    const { doc_id } = await body(w, "b_cli", "From the mate");
    await w.share();
    await w.hide();
    expect(await reads(w, w.me, doc_id)).toBe(true);
    expect(await w.me_.mutation(api.plans.ensureDoc, { plan_id: w.item })).toMatchObject({ doc_id, created: false });
  });

  test("made earlier in the plan's team can still be written by its owner", async () => {
    const w = await world("plan", ({ me, team }) => ({ team_id: team, workspace: `user:${me}` }));
    await tokens(w);
    const { doc_id, doc_revision } = await body(w, "a_cli", "First");
    await w.t.run((ctx: any) => ctx.db.patch(doc_id, { workspace: `team:${w.team}` }));
    expect((await body(w, "a_cli", "Second", doc_revision)).success).toBe(true);
  });

  // A plan filed with --team follows its session like any other, so its doc does too.
  for (const shared of [true, false]) {
    test(`goes back to its owner with a plan filed in the session's team: session ${shared ? "shared before" : "shared later"}`, async () => {
      const w = await world("task", ({ me }) => ({ workspace: `user:${me}` }));
      await tokens(w);
      if (shared) await w.share();
      const { id, doc_id } = await w.me_.mutation(api.plans.create, { api_token: "a_cli", title: "Quietplan", body: "Body", conversation_id: "s1", workspace: "team", team_id: w.team });
      const both = async () => [await w.key(id), await w.key(doc_id), await reads(w, w.mate, doc_id)];
      expect(await both()).toEqual([`team:${w.team}`, `team:${w.team}`, true]);
      if (!shared) await w.share();
      await w.hide();
      await w.t.mutation(internal.teamScopeSweep.sweepPage, { table: "docs", apply: true });
      expect(await both()).toEqual([`user:${w.me}`, `user:${w.me}`, false]);
    });
  }

  const otherTeam = (w: any) => w.t.run(async (ctx: any) => {
    const other = await ctx.db.insert("teams", { name: "Beta", invite_code: "BETA", created_at: 1 });
    await ctx.db.insert("team_memberships", { user_id: w.me, team_id: other, role: "admin", joined_at: 1 });
    return other;
  });

  test("is never handed to the team of a session the plan was filed apart from", async () => {
    const w = await world("task", ({ me }) => ({ workspace: `user:${me}` }));
    await tokens(w);
    const other = await otherTeam(w);
    const { doc_id } = await w.me_.mutation(api.plans.create, { api_token: "a_cli", title: "Quietplan", body: "Body", conversation_id: "s1", workspace: "team", team_id: other });
    await w.share();
    expect(await w.key(doc_id)).toBe(`team:${other}`);
    expect(await reads(w, w.mate, doc_id)).toBe(false);
    expect((await w.me_.query(api.plans.webGet, { short_id: "pl-1" }) as any)?.doc_content).toBe("Body");
  });

  test("stays its owner's through a sweep when the plan is personal and still tagged with the team", async () => {
    const w = await world("plan", ({ me, team, session }) => ({ team_id: team, workspace: `user:${me}`, created_from_conversation_id: session }));
    await w.t.run((ctx: any) => ctx.db.patch(w.session, { is_private: false, team_visibility: "full" }));
    const { doc_id } = await w.me_.mutation(api.plans.ensureDoc, { plan_id: w.item });
    for (const table of ["plans", "docs"] as const) await w.t.mutation(internal.teamScopeSweep.sweepPage, { table, apply: true });
    expect(await w.key(doc_id)).toBe(`user:${w.me}`);
    expect(await w.me_.mutation(api.plans.ensureDoc, { plan_id: w.item })).toMatchObject({ doc_id, created: false });
  });

  // What an agent or a message is handed ends up in a session, whose readers get it with the session.
  const handed = async (w: any, short_id: string) => ({
    mention: JSON.stringify(await w.me_.query(api.docs.expandMentions, { mentions: [{ type: "plan", shortId: short_id }] } as any)),
    snippet: (await w.t.query(api.plans.snippet, { api_token: "a_cli", plan_short_id: short_id })).snippet,
    get: String((await w.t.query(api.plans.get, { api_token: "a_cli", short_id }) as any).doc_content),
  });

  test("is not handed to a session while only its owner may read it and the team reads the plan", async () => {
    const w = await world("task", ({ me }) => ({ workspace: `user:${me}` }));
    await tokens(w);
    const { id, doc_id, short_id } = await w.me_.mutation(api.plans.create, { api_token: "a_cli", title: "Quietplan", body: "Bodytext", conversation_id: "s1", workspace: "personal" });
    for (const text of Object.values(await handed(w, short_id))) expect(text).toContain("Bodytext");
    await w.share();
    expect([await w.key(id), await w.key(doc_id)]).toEqual([`team:${w.team}`, `user:${w.me}`]);
    const texts = await handed(w, short_id);
    expect(texts.mention).toContain("Quietplan");
    for (const text of Object.values(texts)) expect(text).not.toContain("Bodytext");
    // On its own page the owner still sees it, and nobody else does.
    expect((await w.me_.query(api.plans.webGet, { short_id }) as any).doc_content).toBe("Bodytext");
    expect((await w.as(w.mate).query(api.plans.webGet, { short_id }) as any).doc_content).toBeUndefined();
  });

  test("is handed on for a plan only its owner reads when a teammate wrote it", async () => {
    const w = await world("plan", ({ team, session }) => ({ team_id: team, workspace: `team:${team}`, created_from_conversation_id: session }));
    await tokens(w);
    await body(w, "b_cli", "Bodytext");
    await w.share();
    await w.hide();
    expect(await w.key(w.item)).toBe(`user:${w.me}`);
    for (const text of Object.values(await handed(w, "x-1"))) expect(text).toContain("Bodytext");
  });

  test("shows on its plan for the owner when a teammate wrote it and the session is hidden", async () => {
    const w = await world("plan", ({ team, session }) => ({ team_id: team, workspace: `team:${team}`, created_from_conversation_id: session }));
    await tokens(w);
    await body(w, "b_cli", "From the mate");
    await w.share();
    await w.hide();
    expect((await w.me_.query(api.plans.webGet, { short_id: "x-1" }) as any).doc_content).toBe("From the mate");
  });

  describe("made before it took the plan's session", () => {
    const old = async (planKey: "team" | "user", fields: (w: any) => any = () => ({})) => {
      const w = await world("plan", ({ me, team, session }) => ({ team_id: team, workspace: planKey === "team" ? `team:${team}` : `user:${me}`, created_from_conversation_id: session }));
      const doc = await w.t.run(async (ctx: any) => {
        if (planKey === "team") await ctx.db.patch(w.session, { is_private: false, team_visibility: "full" });
        const doc = await row(ctx, "docs", { user_id: w.me, team_id: w.team, workspace: `team:${w.team}`, title: "Quietwork", content: "Body", doc_type: "plan", source: "human", plan_id: w.item, ...fields(w) });
        await ctx.db.patch(w.item, { doc_id: doc });
        return doc;
      });
      const run = async (apply?: boolean) => { const { toOwner, linked } = await w.t.mutation(internal.teamScopeSweep.planDocsPage, { apply }); return { toOwner, linked }; };
      return { ...w, doc, run, state: async () => [await w.key(doc), await reads(w, w.mate, doc)] };
    };

    test("goes back to the owner of a plan that has, its old key kept, and stays there", async () => {
      const w = await old("user");
      expect(await w.run()).toEqual({ toOwner: 1, linked: 0 });
      expect(await w.state()).toEqual([`team:${w.team}`, true]);
      expect(await w.run(true)).toEqual({ toOwner: 1, linked: 0 });
      expect(await w.run(true)).toEqual({ toOwner: 0, linked: 0 });
      await w.t.mutation(internal.teamScopeSweep.sweepPage, { table: "docs", apply: true });
      expect(await w.state()).toEqual([`user:${w.me}`, false]);
      const kept = await w.t.run((ctx: any) => ctx.db.query("replaced_workspace_keys").collect());
      expect(kept.map((r: any) => [r.user_id, r.row_table, r.row_id, r.workspace])).toEqual([[w.me, "docs", w.doc, `team:${w.team}`]]);
      await w.share();
      expect(await w.state()).toEqual([`team:${w.team}`, true]);
    });

    test("stays the team's with its plan, and leaves with it", async () => {
      const w = await old("team");
      expect(await w.run(true)).toEqual({ toOwner: 0, linked: 1 });
      expect(await w.state()).toEqual([`team:${w.team}`, true]);
      expect(await w.run(true)).toEqual({ toOwner: 0, linked: 0 });
      await w.hide();
      expect(await w.state()).toEqual([`user:${w.me}`, false]);
    });

    test("goes back unlinked when a team sees the session of a personal plan, and no share brings it out", async () => {
      const w = await old("user");
      await w.t.run((ctx: any) => ctx.db.patch(w.session, { is_private: false, team_visibility: "full" }));
      expect(await w.run(true)).toEqual({ toOwner: 1, linked: 0 });
      await w.hide();
      await w.share();
      await w.t.mutation(internal.teamScopeSweep.sweepPage, { table: "docs", apply: true });
      expect(await w.state()).toEqual([`user:${w.me}`, false]);
    });

    test("is left alone when it is a teammate's, already the owner's, or another plan's", async () => {
      for (const fields of [(w: any) => ({ user_id: w.mate }), (w: any) => ({ workspace: `user:${w.me}` }), () => ({ plan_id: undefined })]) {
        const w = await old("user", fields);
        const before = await w.t.run((ctx: any) => ctx.db.get(w.doc));
        expect(await w.run(true)).toEqual({ toOwner: 0, linked: 0 });
        expect(await w.t.run((ctx: any) => ctx.db.get(w.doc))).toEqual(before);
      }
    });

    test("goes back unlinked when the plan's session has moved to another team", async () => {
      const w = await old("user");
      const other = await otherTeam(w);
      await w.t.run((ctx: any) => ctx.db.patch(w.session, { team_id: other }));
      expect(await w.run(true)).toEqual({ toOwner: 1, linked: 0 });
      await w.share();
      expect(await w.key(w.doc)).toBe(`user:${w.me}`);
    });

    test("is left in the plan's other team", async () => {
      const w = await old("user");
      const other = await otherTeam(w);
      await w.t.run((ctx: any) => ctx.db.patch(w.item, { workspace: `team:${other}` }));
      expect(await w.run(true)).toEqual({ toOwner: 0, linked: 0 });
      expect(await w.key(w.doc)).toBe(`team:${w.team}`);
    });
  });
});
