// A session started from the web composer is placed by its owner's repo link
// (session-projects.md SP7) only when nothing else places it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { placeByLinkOnCreate } from "./dispatchRepoLinks";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Me" });
    const linked = await ctx.db.insert("projects", { title: "Linked", status: "active", user_id: me, workspace: `user:${me}` } as any);
    const picked = await ctx.db.insert("projects", { title: "Picked", status: "active", user_id: me, workspace: `user:${me}` } as any);
    return { me, linked, picked };
  });
  const as = t.withIdentity({ subject: `${ids.me}|session` });
  const start = async (opts: Record<string, unknown>) => {
    const session_id = `web-${Math.random()}`;
    await as.mutation(api.dispatch.dispatch, { action: "createSession", args: [{ agent_type: "claude_code", project_path: "/work/app", session_id, ...opts }] } as any);
    return (await t.run((ctx) => ctx.db.query("conversations").withIndex("by_session_id", (q) => q.eq("session_id", session_id)).first())) as any;
  };
  return { t, ...ids, as, start };
}

describe("createSession and the repo link", () => {
  test("a composer session in a linked repo lands in the project, by the remote its folder's earlier sessions recorded", async () => {
    const w = await world();
    await w.as.mutation(api.projects.setRepoLink, { project_id: w.linked, repo_key: "github.com/acme/app" } as any);
    await w.t.run((ctx) => ctx.db.insert("conversations", { user_id: w.me, is_private: false, agent_type: "claude_code", session_id: "earlier", project_path: "/work/app", git_root: "/work/app", git_remote_url: "git@github.com:acme/app.git", started_at: 1, updated_at: 1, message_count: 1, status: "active" } as any));
    expect(await w.start({})).toMatchObject({ project_id: w.linked, project_via_link: "new" });
    // A folder nobody recorded a remote for is placed nowhere.
    expect((await w.start({ project_path: "/work/elsewhere" })).project_id).toBeUndefined();
  });

  test("the composer's own pick wins and is no link", async () => {
    const w = await world();
    await w.as.mutation(api.projects.setRepoLink, { project_id: w.linked, repo_key: "github.com/acme/app" } as any);
    await w.t.run((ctx) => ctx.db.insert("conversations", { user_id: w.me, is_private: false, agent_type: "claude_code", session_id: "earlier", project_path: "/work/app", git_root: "/work/app", git_remote_url: "https://github.com/acme/app", started_at: 1, updated_at: 1, message_count: 1, status: "active" } as any));
    const picked = await w.start({ project_id: String(w.picked) });
    expect(String(picked.project_id)).toBe(String(w.picked));
    expect(picked.project_via_link).toBeUndefined();
  });

  test("the link actions ride dispatch: link, move the earlier sessions, undo the move, unlink", async () => {
    const w = await world();
    const earlier = await w.t.run((ctx) => ctx.db.insert("conversations", { user_id: w.me, is_private: false, agent_type: "claude_code", session_id: "earlier", project_path: "/work/app", git_remote_url: "https://github.com/acme/app", started_at: 1, updated_at: 1, message_count: 1, status: "active" } as any));
    const target = { repo_key: "github.com/acme/app" };
    const run = (action: string) => w.as.mutation(api.dispatch.dispatch, { action, args: [String(w.linked), target] } as any);
    await run("setProjectRepoLink");
    expect(await w.as.query(api.projects.listRepoLinks, {})).toHaveLength(1);
    const link = () => w.t.run((ctx) => ctx.db.query("project_repo_links").first()) as Promise<any>;
    const until = async (done: (l: any) => boolean) => {
      for (let i = 0; i < 600 && !done(await link()); i++) await new Promise((r) => setTimeout(r, 10));
    };
    // The side effect only starts the run: its pages are scheduled mutations and the link row carries the progress.
    const nonce = "review-1";
    await w.as.mutation(api.dispatch.dispatch, { action: "previewProjectRepoLinkMove", args: [String(w.linked), target, nonce] } as any);
    await until((l) => l.preview?.done);
    expect((await link()).preview).toEqual({ nonce, count: 1, done: true, capped: false });
    expect(await run("moveSessionsToProjectRepoLink")).toEqual({ started: true });
    await until((l) => !l.move_run);
    expect((await link()).moved_count).toBe(1);
    expect(String(((await w.t.run((ctx) => ctx.db.get(earlier))) as any).project_id)).toBe(String(w.linked));
    expect(await run("undoProjectRepoLinkMove")).toEqual({ started: true });
    await until((l) => !l.move_run);
    expect(((await w.t.run((ctx) => ctx.db.get(earlier))) as any).project_id).toBeUndefined();
    await run("removeProjectRepoLink");
    expect(await w.as.query(api.projects.listRepoLinks, {})).toEqual([]);
  });

  test("a session born under a parent, a task or a plan, or in a named project, is not placed by the link", async () => {
    const w = await world();
    await w.as.mutation(api.projects.setRepoLink, { project_id: w.linked, repo_key: "github.com/acme/app" } as any);
    const place = (over: Record<string, unknown>) => w.t.run((ctx) =>
      placeByLinkOnCreate(ctx as any, w.me, { project: null, parent: null, task: null, plan: null, folder: "/work/app", session: { git_remote_url: "https://github.com/acme/app" }, ...over }));
    expect(await place({})).toMatchObject({ project_id: w.linked, project_via_link: "new" });
    for (const over of [{ project: { _id: "p" } }, { parent: "c1" }, { task: { _id: "t" } }, { plan: "pl" }]) expect(await place(over)).toEqual({});
  });

  test("a session that runs for someone else, on a teammate's shared machine, is never placed by the author's link", async () => {
    const w = await world();
    await w.as.mutation(api.projects.setRepoLink, { project_id: w.linked, repo_key: "github.com/acme/app" } as any);
    const bot = await w.t.run(async (ctx) => {
      const team = await ctx.db.insert("teams", { name: "T", created_at: 1, invite_code: "t" } as any);
      await ctx.db.insert("team_memberships", { user_id: w.me, team_id: team, role: "member", joined_at: 1 } as any);
      const bot = await ctx.db.insert("users", { name: "Box", is_bot: true, team_id: team } as any);
      await ctx.db.insert("devices", { user_id: bot, device_id: "shared-box", label: "box", platform: "linux", last_seen: 1 } as any);
      return bot;
    });
    await w.t.run((ctx) => ctx.db.insert("conversations", { user_id: w.me, is_private: false, agent_type: "claude_code", session_id: "earlier", project_path: "/work/app", git_root: "/work/app", git_remote_url: "https://github.com/acme/app", started_at: 1, updated_at: 1, message_count: 1, status: "active" } as any));
    const theirs = await w.start({ target_device_id: "shared-box" });
    expect(String(theirs.user_id)).toBe(String(bot));
    expect(theirs.project_id).toBeUndefined();
    expect(theirs.project_via_link).toBeUndefined();
    // On the author's own machine the same start is placed.
    expect(String((await w.start({})).project_id)).toBe(String(w.linked));
  });

  test("a person with no link costs a create no conversation read at all", async () => {
    const w = await world();
    const reads: string[] = [];
    const watch = (ctx: any) => ({ ...ctx, db: new Proxy(ctx.db, { get: (t, k) => (k === "query" ? (table: string) => { reads.push(table); return t.query(table); } : typeof t[k] === "function" ? t[k].bind(t) : t[k]) }) });
    const place = (w2: typeof w) => w2.t.run((ctx) => placeByLinkOnCreate(watch(ctx) as any, w2.me, { project: null, parent: null, task: null, plan: null, folder: "/work/app", session: {} }));
    expect(await place(w)).toEqual({});
    expect(reads).toEqual(["project_repo_links"]);
    // With a link, the folder's earlier sessions are consulted for a remote.
    await w.as.mutation(api.projects.setRepoLink, { project_id: w.linked, repo_key: "github.com/acme/app" } as any);
    reads.length = 0;
    await place(w);
    expect(reads).toContain("conversations");
  });
});
