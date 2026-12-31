// org.where: a session reads where it sits. The ownership rule places a bound
// session (S26, most specific role wins), a folder places nothing (S35), a
// standing session is its role, and the chain runs up to a person.
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { computeOrgWhere, orgWhereTeam } from "./orgWhere";
import { sessionProject } from "./projectContext";
import { provisionalTitle } from "./lib/provisionalTitle";
import { orgContextBlock } from "@codecast/shared/contracts/orgWhere";

const ME = "u".repeat(31) + "m";
const SAM = "u".repeat(31) + "s";
const TEAM = "teams_acme" as any;
const WS = `team:${TEAM}`;
const P = "projects_growth";
const PLAN = "plans_seo";
const GROWTH = "org_roles_growth";
const SEO = "org_roles_seo";
const HOP = "org_roles_hop";

const role = (over: any) => ({ team_id: TEAM, status: "active", scope: { project_ids: [], plan_ids: [] }, created_at: 1, ...over });
const conv = (over: any) => ({ user_id: ME, team_id: TEAM, status: "active", agent_type: "claude", created_at: 1, updated_at: 1, message_count: 1, ...over });

function db() {
  return makeFakeDb({
    users: [{ _id: ME, name: "Ashot" }, { _id: SAM, name: "Sam" }],
    teams: [{ _id: TEAM, name: "Acme" }],
    team_memberships: [
      { _id: "m1", user_id: ME, team_id: TEAM, role: "admin", joined_at: 1 },
      { _id: "m2", user_id: SAM, team_id: TEAM, role: "member", joined_at: 1 },
    ],
    projects: [{ _id: P, user_id: ME, team_id: TEAM, workspace: WS, short_id: "pr-1", title: "Growth", goal: "Reach 1k teams", status: "active", created_at: 1, updated_at: 1 }],
    plans: [{ _id: PLAN, user_id: ME, team_id: TEAM, workspace: WS, project_id: P, short_id: "pl-1", title: "Search", status: "active", created_at: 1, updated_at: 1 }],
    tasks: [{ _id: "tasks_t1", user_id: ME, team_id: TEAM, workspace: WS, plan_id: PLAN, short_id: "ct-1", title: "Fix sitemap", status: "open", created_at: 1, updated_at: 1 }],
    org_roles: [
      role({ _id: GROWTH, short_id: "or-1", handle: "growth", name: "Growth lead", reports_to: { kind: "user", user_id: ME }, scope: { project_ids: [P], plan_ids: [] } }),
      role({ _id: SEO, short_id: "or-2", handle: "seo", name: "SEO lead", reports_to: { kind: "role", role_id: GROWTH }, scope: { project_ids: [], plan_ids: [PLAN] } }),
      role({ _id: HOP, short_id: "or-3", handle: "head-of-people", name: "Head of People", reports_to: { kind: "user", user_id: SAM } }),
      role({ _id: "org_roles_gone", short_id: "or-4", handle: "gone", name: "Retired", status: "retired", reports_to: { kind: "user", user_id: ME } }),
    ],
    anchors: [],
    initiatives: [
      { _id: "initiatives_top", workspace: WS, short_id: "in-1", title: "Reach 1k teams", status: "active", project_ids: [], metrics: [] },
      { _id: "initiatives_win", workspace: WS, short_id: "in-2", title: "Win search", status: "active", project_ids: [P], parent_initiative_id: "initiatives_top", metrics: [] },
    ],
    conversations: [
      conv({ _id: "conversations_bound", short_id: "jx1", title: "Sitemap fix", subtitle: "Repairs the sitemap", active_task_id: "tasks_t1", project_path: "/repo/growth" }),
      conv({ _id: "conversations_worker", short_id: "jx2", title: "Sitemap worker", parent_conversation_id: "conversations_bound", project_path: "/repo/growth" }),
      conv({ _id: "conversations_standing", short_id: "jx3", title: "Growth lead", standing_role_id: GROWTH }),
    ],
  });
}

const read = async (id: string | null) => {
  const ctx = { db: db() };
  return computeOrgWhere(ctx, ME as any, TEAM, id ? await ctx.db.get(id as any) : null);
};

describe("org.where", () => {
  test("a title that is only the brief's cut opening is never read back as context", async () => {
    const ctx = { db: db() };
    const brief = "Before anything else, and over anything your brief recommends: Open no folder outside your checkout, call neither cast vault nor cast remote, and run no tests.";
    const cut = provisionalTitle(brief) as { title: string };
    expect(cut.title).toEndWith("call neither cast vault nor cast");
    const block = async (over: any) => orgContextBlock((await computeOrgWhere(ctx, ME as any, TEAM, conv({ _id: "conversations_reader", short_id: "jx7", first_prompt: brief, ...cut, ...over })))!);
    expect(await block({})).toContain("\nThis session: jx7, Ashot's session\n");
    // Its workers are told of it the same way.
    await ctx.db.insert("conversations", conv({ _id: "conversations_reader", short_id: "jx7", first_prompt: brief, ...cut }) as any);
    const worker = await block({ _id: "conversations_under", short_id: "jx8", parent_conversation_id: "conversations_reader" });
    expect(worker).toContain("Spawned by: jx7. That session is your lead.");
    expect(worker).not.toContain("cast vault");
    // A name the title pass or a person gave stands.
    expect(await block({ title: "Prompt economy review", subtitle: "Reads the prompt" })).toContain("This session: jx7 Prompt economy review, Ashot's session");
    expect(await block({ title: "Economy reader", title_is_custom: true })).toContain("This session: jx7 Economy reader, Ashot's session");
  });

  test("a bound session sits under the most specific role, with the chain to a person and the goals it serves", async () => {
    const w = (await read("conversations_bound"))!;
    expect(w.work.task?.short_id).toBe("ct-1");
    expect(w.work.plan?.short_id).toBe("pl-1");
    expect(w.work.project?.title).toBe("Growth");
    expect(w.seat).toEqual({ how: "owner", handles: ["seo"] });
    expect(w.chain).toEqual(["@growth", "Ashot"]);
    expect(w.card?.handle).toBe("seo");
    expect(w.roles.map((r) => r.handle)).toEqual(["growth", "seo", "head-of-people"]);
    expect(w.roles.find((r) => r.handle === "head-of-people")?.whole_workspace).toBe(true);
    expect(w.roles.find((r) => r.handle === "seo")?.seat).toBe(true);
    const text = orgContextBlock(w);
    expect(text).toContain("The role that answers for this work: @seo (SEO lead), reporting to @growth → Ashot.");
    expect(text).toContain("@head-of-people Head of People · reports to Sam · looks after whatever no narrower role covers");
    expect(text).toContain("Two kinds of instruction reach you");
  });

  test("a priority's own session bound to a team plan answers to its owner, not the plan's lead role", async () => {
    const ctx = { db: db() };
    await ctx.db.insert("priorities", { _id: "priorities_p1", workspace: WS, user_id: ME, title: "Win search", status: "active", session_id: "conversations_bound", created_at: 1, updated_at: 1 });
    await ctx.db.patch("conversations_bound" as any, { priority_id: "priorities_p1" });
    const w = (await computeOrgWhere(ctx, ME as any, TEAM, await ctx.db.get("conversations_bound" as any)))!;
    expect(w.work.plan?.short_id).toBe("pl-1");
    expect(w.seat).toEqual({ how: "none", handles: [] });
    expect(orgContextBlock(w)).not.toContain("@seo (SEO lead)");
    // Filed under a priority it is not the own session of, the plan's lead still answers for it.
    await ctx.db.patch("priorities_p1" as any, { session_id: "conversations_other" });
    expect((await computeOrgWhere(ctx, ME as any, TEAM, await ctx.db.get("conversations_bound" as any)))!.seat).toEqual({ how: "owner", handles: ["seo"] });
  });

  test("a spawned worker bound to nothing sits under no role, whatever its folder, and names its lead", async () => {
    const w = (await read("conversations_worker"))!;
    expect(w.seat).toEqual({ how: "none", handles: [] });
    expect(w.card).toBeNull();
    expect(w.session?.lead?.short_id).toBe("jx1");
    const text = orgContextBlock(w);
    expect(text).toContain("Spawned by: jx1 Sitemap fix. That session is your lead.");
    expect(text).toContain("it answers to Ashot");
  });

  test("the task, the plan and the lead are named only when the person may open them", async () => {
    const ctx = { db: db() };
    for (const id of ["tasks_t1", PLAN]) await ctx.db.patch(id as any, { workspace: `user:${SAM}`, user_id: SAM });
    await ctx.db.patch("conversations_bound" as any, { user_id: SAM, is_private: true, team_visibility: "private" });
    await ctx.db.patch("conversations_worker" as any, { active_task_id: "tasks_t1" });
    const w = (await computeOrgWhere(ctx, ME as any, TEAM, await ctx.db.get("conversations_worker" as any)))!;
    expect(w.work).toMatchObject({ task: null, plan: null });
    expect(w.session).toMatchObject({ short_id: "jx2", lead: null });
    expect(JSON.stringify([w.work, w.session])).not.toMatch(/Fix sitemap|Search|Sitemap fix/);
  });

  test("a standing session is its role, and its card carries what the area serves", async () => {
    const w = (await read("conversations_standing"))!;
    expect(w.seat).toEqual({ how: "standing", handles: ["growth"] });
    expect(w.chain).toEqual(["Ashot"]);
    expect(w.card?.initiatives?.[0]).toMatchObject({ short_id: "in-2", chain: ["Reach 1k teams"] });
    expect(orgContextBlock(w)).toContain("Serves: Win search (in-2), under Reach 1k teams");
  });

  test("no session still shows the roster; a workspace with no live roles says nothing", async () => {
    const w = (await read(null))!;
    expect(w.session).toBeNull();
    expect(w.roles).toHaveLength(3);
    const empty = makeFakeDb({ users: [{ _id: ME, name: "Ashot" }], teams: [{ _id: TEAM, name: "Acme" }], team_memberships: [{ _id: "m1", user_id: ME, team_id: TEAM, role: "admin", joined_at: 1 }], org_roles: [], anchors: [] });
    expect(await computeOrgWhere({ db: empty }, ME as any, TEAM, null)).toBeNull();
  });

  test("Working on names the derived project: a joined session's own pick, a worker's through its parent", async () => {
    const ctx = { db: db() };
    await ctx.db.insert("conversations", conv({ _id: "conversations_joined", short_id: "jx4", title: "Joined", project_id: P }) as any);
    const joined = (await computeOrgWhere(ctx, ME as any, TEAM, await ctx.db.get("conversations_joined" as any)))!;
    expect(joined.work.project?.short_id).toBe("pr-1");
    expect(orgContextBlock(joined)).toContain("Working on: project pr-1 Growth");
    await ctx.db.insert("conversations", conv({ _id: "conversations_jw", short_id: "jx5", title: "Its worker", parent_conversation_id: "conversations_joined" }) as any);
    const worker = (await computeOrgWhere(ctx, ME as any, TEAM, await ctx.db.get("conversations_jw" as any)))!;
    expect(worker.work.project?.title).toBe("Growth");
    expect(worker.project_context?.title).toBe("Growth");
    expect(worker.project_context?.goal).toBe("Reach 1k teams");
  });

  test("org.where and forSession read the same project for every session, a task filed only under a plan included", async () => {
    const ctx = { db: db() };
    for (const id of ["conversations_bound", "conversations_worker", "conversations_standing"]) {
      const c = await ctx.db.get(id as any);
      const w = await computeOrgWhere(ctx, ME as any, TEAM, c);
      const read = await sessionProject(ctx, ME as any, c);
      expect(w?.work.project?.title ?? null).toBe(read?.title ?? null);
      expect(w?.project_context?.id ?? null).toBe(read ? String(read._id) : null);
    }
    expect((await sessionProject(ctx, ME as any, await ctx.db.get("conversations_bound" as any)))?.title).toBe("Growth");
  });

  test("a session in a project gets its context even where the workspace has no roles", async () => {
    const solo = makeFakeDb({
      users: [{ _id: ME, name: "Ashot" }],
      org_roles: [], anchors: [], team_memberships: [],
      projects: [{ _id: "projects_me", user_id: ME, workspace: `user:${ME}`, short_id: "pj-me", title: "Mine", instructions: "Use bun.", status: "active", created_at: 1, updated_at: 1 }],
      docs: [
        { _id: "docs_a", user_id: ME, workspace: `user:${ME}`, project_id: "projects_me", pinned: true, title: "Fact A", content: "# Fact A\n\nAlpha.", created_at: 1, updated_at: 1 },
        { _id: "docs_b", user_id: ME, workspace: `user:${ME}`, project_id: "projects_me", pinned: false, title: "Unpinned", content: "x", created_at: 2, updated_at: 2 },
        { _id: "docs_c", user_id: ME, workspace: `user:${ME}`, project_id: "projects_me", pinned: true, archived_at: 5, title: "Archived", content: "x", created_at: 3, updated_at: 3 },
        { _id: "docs_d", user_id: SAM, workspace: `user:${SAM}`, project_id: "projects_me", pinned: true, title: "Sam's private", content: "x", created_at: 4, updated_at: 4 },
      ],
      conversations: [conv({ _id: "conversations_mine", team_id: undefined, short_id: "jx9", title: "Mine", project_id: "projects_me" })],
    });
    const ctx = { db: solo };
    const w = (await computeOrgWhere(ctx, ME as any, undefined, await solo.get("conversations_mine" as any)))!;
    expect(w.roles).toEqual([]);
    expect(w.project_context?.instructions).toBe("Use bun.");
    expect(w.project_context?.memory).toEqual([{ id: "docs_a", title: "Fact A", gist: "Alpha." }]);
    expect(w.project_context?.is_main).toBe(false);
    expect(await computeOrgWhere(ctx, ME as any, undefined, null)).toBeNull();
  });

  test("team chat names the rooms that touch the session and what reaches it", async () => {
    const ctx = { db: db() };
    await ctx.db.patch(TEAM, { features: { chat: true } });
    const chan = (over: any) => ({ team_id: TEAM, created_by: ME, created_at: 1, updated_at: 1, kind: "public", ...over });
    await ctx.db.insert("chat_channels", chan({ _id: "chat_channels_general", name: "general", is_default: true }));
    await ctx.db.insert("chat_channels", chan({ _id: "chat_channels_seo", name: "seo" }));
    await ctx.db.insert("chat_channels", chan({ _id: "chat_channels_sitemap", name: "sitemap", kind: "private" }));
    await ctx.db.insert("chat_channels", chan({ _id: "chat_channels_old", name: "old", archived_at: 5 }));
    await ctx.db.patch(SEO as any, { follow_channel_ids: ["chat_channels_seo", "chat_channels_old"] });
    await ctx.db.insert("chat_channel_agents", { channel_id: "chat_channels_sitemap", conversation_id: "conversations_bound", short_id: "jx1", added_by: ME, added_at: 1 });
    await ctx.db.insert("slack_channel_links", { team_id: TEAM, chat_channel_id: "chat_channels_seo", kind: "channel", direction: "both", slack_channel_id: "C1", options: {} });
    const w = (await computeOrgWhere(ctx, ME as any, TEAM, await ctx.db.get("conversations_bound" as any)))!;
    expect(w.chat?.rooms.map((r) => r.name)).toEqual(["sitemap", "seo", "general"]);
    const block = orgContextBlock(w);
    expect(block).toContain("Team chat: #sitemap (you are a member) · #seo (your role's room, mirrored to Slack) · #general.");
    expect(block).toContain("names you (@jx1)");

    await ctx.db.patch(TEAM, { features: { chat: false } });
    expect((await computeOrgWhere(ctx, ME as any, TEAM, await ctx.db.get("conversations_bound" as any)))!.chat).toBeNull();
  });
  test("priorities on where the session counts is flagged, and keeps the read in a workspace with no roles", async () => {
    // A fresh db per case: the feature flag is read once per transaction (lib/priorityPassSchedule prioritiesOn).
    expect((await read("conversations_bound")).priorities).toBeUndefined();
    const on = { db: db() };
    await on.db.patch(TEAM, { features: { priorities: true } });
    expect((await computeOrgWhere(on, ME as any, TEAM, await on.db.get("conversations_bound" as any)))!.priorities).toBe(true);
    // A session counting in a team with priorities off says nothing, though another team of its person has them on:
    // `cast priorities create` writes where the session counts, and is refused there.
    const elsewhere = { db: db() };
    await elsewhere.db.insert("teams", { _id: "teams_other", name: "Other", features: { priorities: true } });
    await elsewhere.db.insert("team_memberships", { _id: "m3", user_id: ME, team_id: "teams_other", role: "member", joined_at: 1 });
    expect((await computeOrgWhere(elsewhere, ME as any, TEAM, await elsewhere.db.get("conversations_bound" as any)))!.priorities).toBeUndefined();

    const roleless = { db: db() };
    for (const r of await roleless.db.query("org_roles").collect()) await roleless.db.delete(r._id);
    expect(await computeOrgWhere(roleless, ME as any, TEAM, null)).toBeNull();
    const rolelessOn = { db: db() };
    for (const r of await rolelessOn.db.query("org_roles").collect()) await rolelessOn.db.delete(r._id);
    await rolelessOn.db.patch(TEAM, { features: { priorities: true } });
    const w = (await computeOrgWhere(rolelessOn, ME as any, TEAM, null))!;
    expect(w.roles).toEqual([]);
    expect(w.priorities).toBe(true);
  });
});

describe("which org a session reads: its folder's, never the active team's", () => {
  // Ashot's active team is Acme; ~/code/acme is mapped to it, ~/.claude to nothing.
  const teamDb = () => makeFakeDb({
    users: [{ _id: ME, name: "Ashot", active_team_id: TEAM }],
    team_memberships: [{ _id: "m1", user_id: ME, team_id: TEAM, role: "admin", joined_at: 1 }],
    directory_team_mappings: [{ _id: "dm1", user_id: ME, path_prefix: "/home/a/code/acme", team_id: TEAM, auto_share: true, created_at: 1 }],
  });
  const team = (args: { team_id?: any; cwd?: string }, conv: any) => orgWhereTeam({ db: teamDb() }, ME as any, args, conv);

  test("a session's own folder decides: a personal session reads its personal org, never the active team's", async () => {
    expect(await team({}, { team_id: undefined })).toBeUndefined();
    expect(await team({ cwd: "/home/a/code/acme" }, { team_id: undefined })).toBeUndefined();
    expect(await team({}, { team_id: TEAM })).toBe(TEAM);
  });

  test("a session not synced yet reads the org its folder maps to, and an unmapped folder's is personal", async () => {
    expect(await team({ cwd: "/home/a/code/acme/web" }, null)).toBe(TEAM);
    expect(await team({ cwd: "/home/a/.claude" }, null)).toBeUndefined();
  });

  test("a read from outside any session follows the active team; a named team wins over everything", async () => {
    expect(await team({}, null)).toBe(TEAM);
    expect(await team({ team_id: "teams_other" }, { team_id: undefined })).toBe("teams_other");
  });
});
