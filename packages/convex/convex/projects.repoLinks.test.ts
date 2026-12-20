import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { runPage } from "./lib/projectRepoLinks";
import { SCAN_JUMPS, SCAN_ROWS, scanPage } from "./lib/repoLinkScan";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { effectiveSessionProjectId } from "./sessionProjects";

setDefaultTimeout(60_000);

const TOKEN = "repo-link-owner-token";
const REPO = "github.com/acme/app";

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const user = (name: string) => ctx.db.insert("users", { name });
    const me = await user("Me");
    const stranger = await user("Stranger");
    const team = await ctx.db.insert("teams", { name: "T", created_at: now, invite_code: "t" } as any);
    const other = await ctx.db.insert("teams", { name: "O", created_at: now, invite_code: "o" } as any);
    await ctx.db.insert("team_memberships", { user_id: me, team_id: team, role: "member", joined_at: now } as any);
    await ctx.db.insert("team_memberships", { user_id: stranger, team_id: other, role: "member", joined_at: now } as any);
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    const project = (title: string, user_id: any, team_id?: any) => ctx.db.insert("projects", { title, status: "active", user_id, ...(team_id ? { team_id, workspace: `team:${team_id}` } : { workspace: `user:${user_id}` }) } as any);
    const mine = await project("Mine", me);
    const mine2 = await project("Mine too", me);
    const theirs = await project("Theirs", stranger, other);
    return { me, stranger, mine, mine2, theirs };
  });
  const as = (id: any) => t.withIdentity({ subject: id });
  const session = (over: Record<string, unknown> = {}) => t.run((ctx) => ctx.db.insert("conversations", {
    user_id: ids.me, is_private: false, agent_type: "claude_code", session_id: `s-${Math.random()}`,
    started_at: Date.now(), updated_at: Date.now(), message_count: 1, status: "active", ...over,
  } as any));
  const row = (id: any) => t.run((ctx) => ctx.db.get(id)) as Promise<any>;
  const link = (project_id: any, over: Record<string, unknown> = {}) => as(ids.me).mutation(api.projects.setRepoLink, { project_id, repo_key: REPO, ...over } as any);
  const create = async (args: Record<string, unknown>) => {
    const id = await t.mutation(api.conversations.createConversation, { user_id: ids.me, project_path: "/work/app", api_token: TOKEN, agent_type: "claude_code", session_id: `c-${Math.random()}`, ...args } as any);
    return (await row(id)) as any;
  };
  const device = (device_id: string) => t.run((ctx) => ctx.db.insert("devices", { user_id: ids.me, device_id, label: device_id, platform: "linux", last_seen: Date.now() } as any));
  const effective = (id: any) => t.run(async (ctx) => String(await effectiveSessionProjectId(ctx as any, (await ctx.db.get(id))!)));
  return { t, ...ids, as, session, row, link, create, effective, device };
}

describe("the link itself", () => {
  test("links a repo to a project, listed to its owner alone", async () => {
    const w = await world();
    const { link: made } = await w.link(w.mine);
    expect(made).toMatchObject({ project_id: w.mine, repo_key: REPO });
    expect(await w.as(w.me).query(api.projects.listRepoLinks, {})).toHaveLength(1);
    expect(await w.as(w.stranger).query(api.projects.listRepoLinks, {})).toEqual([]);
    expect(await w.t.query(api.projects.listRepoLinks, {})).toEqual([]);
  });

  test("refuses a project the person cannot read, a raw remote, and a half-named folder", async () => {
    const w = await world();
    await expect(w.link(w.theirs)).rejects.toThrow("Project not found");
    await expect(w.link(w.mine, { repo_key: "git@github.com:acme/app.git" })).rejects.toThrow("names no repo");
    await expect(w.as(w.me).mutation(api.projects.setRepoLink, { project_id: w.mine, folder_path: "/x" } as any)).rejects.toThrow("names no repo");
    expect(await w.t.run((ctx) => ctx.db.query("project_repo_links").collect())).toEqual([]);
  });

  test("two projects cannot hold one repo: the newer link takes it over and the old project's link goes", async () => {
    const w = await world();
    await w.link(w.mine);
    const { replaced_project_id } = await w.link(w.mine2);
    expect(replaced_project_id).toBe(w.mine);
    const rows = await w.t.run((ctx) => ctx.db.query("project_repo_links").collect());
    expect(rows).toHaveLength(1);
    expect(String(rows[0].project_id)).toBe(String(w.mine2));
    // Linking it again to the same project changes nothing.
    expect((await w.link(w.mine2)).replaced_project_id).toBeNull();
  });

  test("a folder with no remote links per machine, by path", async () => {
    const w = await world();
    await w.device("box");
    await w.as(w.me).mutation(api.projects.setRepoLink, { project_id: w.mine, device_id: "box", folder_path: "/home/me/scratch/" } as any);
    const rows = await w.t.run((ctx) => ctx.db.query("project_repo_links").collect());
    expect(rows[0]).toMatchObject({ device_id: "box", folder_path: "/home/me/scratch" });
    const onBox = await w.create({ git_root: "/home/me/scratch", project_path: "/home/me/scratch", owner_device_id: "box" });
    const onMac = await w.create({ git_root: "/home/me/scratch", project_path: "/home/me/scratch", owner_device_id: "mac" });
    expect(String(onBox.project_id)).toBe(String(w.mine));
    expect(onMac.project_id).toBeUndefined();
  });

  test("unlinking removes the link and moves nothing", async () => {
    const w = await world();
    await w.link(w.mine);
    const placed = await w.create({ git_remote_url: "https://github.com/acme/app" });
    await w.as(w.me).mutation(api.projects.removeRepoLink, { project_id: w.mine, repo_key: REPO } as any);
    expect(await w.t.run((ctx) => ctx.db.query("project_repo_links").collect())).toEqual([]);
    expect(String((await w.row(placed._id)).project_id)).toBe(String(w.mine));
    // Only the owner's own link can be removed.
    await w.link(w.mine);
    expect((await w.as(w.stranger).mutation(api.projects.removeRepoLink, { project_id: w.mine, repo_key: REPO } as any)).removed).toBe(false);
  });
});

describe("a new session is placed by the link", () => {
  test("a session born in the repo, on any machine and by any remote spelling, lands in the project", async () => {
    const w = await world();
    await w.link(w.mine);
    const a = await w.create({ git_remote_url: "git@github.com:Acme/App.git", owner_device_id: "mac" });
    const b = await w.create({ git_remote_url: "https://github.com/acme/app/", owner_device_id: "box", project_path: "/home/me/src/app" });
    for (const c of [a, b]) expect(c).toMatchObject({ project_id: w.mine, project_via_link: "new" });
    expect((await w.create({ git_remote_url: "https://github.com/acme/other" })).project_id).toBeUndefined();
    expect((await w.create({})).project_id).toBeUndefined();
  });

  test("a session with no link, or another person's link, is placed nowhere", async () => {
    const w = await world();
    expect((await w.create({ git_remote_url: "https://github.com/acme/app" })).project_id).toBeUndefined();
    await w.as(w.stranger).mutation(api.projects.setRepoLink, { project_id: w.theirs, repo_key: REPO } as any);
    expect((await w.create({ git_remote_url: "https://github.com/acme/app" })).project_id).toBeUndefined();
  });

  test("a subagent, a worker or an imported old session is not placed", async () => {
    const w = await world();
    await w.link(w.mine);
    const parent = await w.session({ git_remote_url: "https://github.com/acme/app" });
    const remote = { git_remote_url: "https://github.com/acme/app" };
    expect((await w.create({ ...remote, parent_conversation_id: parent })).project_id).toBeUndefined();
    expect((await w.create({ ...remote, is_subagent: true })).project_id).toBeUndefined();
    expect((await w.create({ ...remote, started_at: Date.now() - 3 * 24 * 3600 * 1000 })).project_id).toBeUndefined();
  });

  test("a session that learns its remote just after it starts is placed, and an old one never is", async () => {
    const w = await world();
    await w.link(w.mine);
    const fresh = await w.session({ project_path: "/work/app" });
    const old = await w.session({ project_path: "/work/app", started_at: Date.now() - 3 * 3600 * 1000 });
    const taken = await w.session({ project_path: "/work/app", project_id: w.mine2 });
    for (const id of [fresh, old, taken]) await w.as(w.me).mutation(api.conversations.updateGitState, { conversation_id: String(id), git_remote_url: "https://github.com/acme/app" });
    expect(await w.row(fresh)).toMatchObject({ project_id: w.mine, project_via_link: "new" });
    expect((await w.row(old)).project_id).toBeUndefined();
    expect(String((await w.row(taken)).project_id)).toBe(String(w.mine2));
    expect((await w.row(taken)).project_via_link).toBeUndefined();
  });

  test("a project the person can no longer read places nothing", async () => {
    const w = await world();
    await w.link(w.mine);
    await w.t.run((ctx) => ctx.db.patch(w.mine as any, { user_id: w.stranger, workspace: `user:${w.stranger}` } as any));
    expect((await w.create({ git_remote_url: "https://github.com/acme/app" })).project_id).toBeUndefined();
  });
});

describe("precedence: the link ranks last", () => {
  test("a task, a plan, a parent and a pick all beat a link-placed project", async () => {
    const w = await world();
    await w.link(w.mine);
    const placed = await w.create({ git_remote_url: "https://github.com/acme/app" });
    expect(await w.effective(placed._id)).toBe(String(w.mine));

    // A task bound later, in another project.
    const task = await w.t.run((ctx) => ctx.db.insert("tasks", { title: "t", status: "open", project_id: w.mine2, user_id: w.me } as any));
    await w.t.run((ctx) => ctx.db.patch(placed._id, { active_task_id: task } as any));
    expect(await w.effective(placed._id)).toBe(String(w.mine2));
    await w.t.run((ctx) => ctx.db.patch(placed._id, { active_task_id: undefined } as any));

    // A parent in another project.
    const parent = await w.session({ project_id: w.mine2 });
    await w.t.run((ctx) => ctx.db.patch(placed._id, { spawned_by_conversation_id: parent } as any));
    expect(await w.effective(placed._id)).toBe(String(w.mine2));
    await w.t.run((ctx) => ctx.db.patch(placed._id, { spawned_by_conversation_id: undefined } as any));

    // A pick by hand clears the marker and sticks.
    await w.as(w.me).mutation(api.sessionProjects.setSessionProject, { session: String(placed._id), project_id: w.mine2 });
    expect(await w.row(placed._id)).toMatchObject({ project_id: w.mine2 });
    expect((await w.row(placed._id)).project_via_link).toBeUndefined();
  });

  test("taking a link-placed session out of its project sticks", async () => {
    const w = await world();
    await w.link(w.mine);
    const placed = await w.create({ git_remote_url: "https://github.com/acme/app" });
    await w.as(w.me).mutation(api.sessionProjects.setSessionProject, { session: String(placed._id), project_id: null });
    const after = await w.row(placed._id);
    expect(after.project_id).toBeUndefined();
    expect(after.project_via_link).toBe("none");
  });

  test("a project picked at creation is the pick, never the link", async () => {
    const w = await world();
    await w.link(w.mine);
    const picked = await w.session({ project_id: w.mine2, git_remote_url: "https://github.com/acme/app" });
    expect(await w.effective(picked)).toBe(String(w.mine2));
  });
});

/** A db that counts the conversation rows a function reads, to hold a page to its own range. */
function counting(ctx: any) {
  const reads = { conversations: 0 };
  const wrap = (q: any, table: string): any => new Proxy(q, {
    get(target, key) {
      const v = target[key];
      if (typeof v !== "function") return v;
      return (...args: any[]) => {
        const out = v.apply(target, args);
        if (key === "withIndex" || key === "filter" || key === "order") return wrap(out, table);
        if (key === "first") return out.then((r: any) => { if (r && table === "conversations") reads.conversations++; return r; });
        if (key === "paginate") return out.then((r: any) => { if (table === "conversations") reads.conversations += r.page.length; return r; });
        if (key === "take" || key === "collect") return out.then((r: any) => { if (table === "conversations") reads.conversations += r.length; return r; });
        return out;
      };
    },
  });
  return { ctx: { ...ctx, db: new Proxy(ctx.db, { get: (target, key) => (key === "query" ? (table: string) => wrap(target.query(table), table) : typeof target[key] === "function" ? target[key].bind(target) : target[key]) }) }, reads };
}

describe("the one-time move, and its undo", () => {
  const remote = "https://github.com/acme/app.git";
  const seeded = async () => {
    const w = await world();
    const mine = await w.session({ git_remote_url: remote, git_root: "/a" });
    const respelled = await w.session({ git_remote_url: "git@github.com:acme/app.git", git_root: "/b" });
    const alreadyPicked = await w.session({ git_remote_url: remote, project_id: w.mine2 });
    const withTask = await w.session({ git_remote_url: remote, active_task_id: await w.t.run((ctx) => ctx.db.insert("tasks", { title: "t", status: "open", user_id: w.me } as any)) });
    const child = await w.session({ git_remote_url: remote, spawned_by_conversation_id: mine });
    const elsewhere = await w.session({ git_remote_url: "https://github.com/acme/other" });
    const strangers = await w.t.run((ctx) => ctx.db.insert("conversations", { user_id: w.stranger, is_private: false, agent_type: "claude_code", session_id: "x", started_at: 1, updated_at: 1, message_count: 1, status: "active", git_remote_url: remote } as any));
    await w.link(w.mine);
    return { w, mine, respelled, alreadyPicked, withTask, child, elsewhere, strangers };
  };
  const ref = (w: any) => ({ project_id: w.mine, repo_key: REPO });
  const linkRow = (w: any) => w.t.run((ctx: any) => ctx.db.query("project_repo_links").first()) as Promise<any>;
  // The pages are scheduled mutations: wait for the link row to say a run is over.
  const until = async (w: any, done: (l: any) => boolean) => {
    for (let i = 0; i < 600; i++) {
      if (done(await linkRow(w))) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("the run never finished");
  };
  const moveAll = async (w: any) => {
    await w.as(w.me).mutation(api.projects.moveSessionsToRepoLink, ref(w));
    await until(w, (l) => !l.move_run);
  };
  const previewOf = async (w: any, nonce = "n1") => {
    await w.as(w.me).mutation(api.projects.previewRepoLinkMove, { ...ref(w), nonce });
    await until(w, (l) => l.preview?.nonce === nonce && l.preview.done);
    return (await linkRow(w)).preview;
  };
  const marked = (w: any) => w.t.run((ctx: any) => ctx.db.query("conversations").collect()).then((rows: any[]) => rows.filter((c) => c.project_via_link?.startsWith("move:")));

  test("the review's count is the set the move then takes, whatever the store holds", async () => {
    const { w, mine, respelled } = await seeded();
    // Sessions long gone from any window, archived or not: the count and the move both reach them.
    for (let i = 0; i < 7; i++) await w.session({ git_remote_url: remote, status: "completed", started_at: 1, updated_at: 1 });
    expect(await previewOf(w)).toEqual({ nonce: "n1", count: 9, done: true, capped: false });
    await moveAll(w);
    const taken = await marked(w);
    expect(taken).toHaveLength(9);
    expect(taken.map((c: any) => String(c._id))).toEqual(expect.arrayContaining([String(mine), String(respelled)]));
    expect((await linkRow(w))).toMatchObject({ moved_count: 9, move_mark: taken[0].project_via_link });
    expect((await linkRow(w)).move_run).toBeUndefined();
    // Counting changes nothing.
    expect(await previewOf(w, "n2")).toMatchObject({ nonce: "n2", count: 0, done: true });
  });

  test("a count stops at its cap and says so", async () => {
    const w = await world();
    await w.link(w.mine);
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 1010; i++) await ctx.db.insert("conversations", { user_id: w.me, is_private: false, agent_type: "claude_code", session_id: `m-${i}`, started_at: 1, updated_at: 1, message_count: 1, status: "completed", git_remote_url: "https://github.com/acme/app" } as any);
    });
    await w.as(w.me).mutation(api.projects.previewRepoLinkMove, { project_id: w.mine, repo_key: REPO, nonce: "n" });
    await until(w, (l) => l.preview?.done);
    expect((await linkRow(w)).preview).toEqual({ nonce: "n", count: 1000, done: true, capped: true });
  });

  test("moves only the owner's sessions nothing else places, marks them, and a second run moves nothing", async () => {
    const { w, mine, respelled, alreadyPicked, withTask, child, elsewhere, strangers } = await seeded();
    await moveAll(w);
    const mark = (await linkRow(w)).move_mark;
    for (const id of [mine, respelled]) expect(await w.row(id)).toMatchObject({ project_id: w.mine, project_via_link: mark });
    for (const id of [alreadyPicked, withTask, child, elsewhere, strangers]) expect((await w.row(id)).project_via_link).toBeUndefined();
    expect(String((await w.row(alreadyPicked)).project_id)).toBe(String(w.mine2));
    expect((await w.row(strangers)).project_id).toBeUndefined();
    await moveAll(w);
    expect(await linkRow(w)).toMatchObject({ move_mark: mark, moved_count: 2 });
    // The child follows its parent into the project without a write.
    expect(await w.effective(child)).toBe(String(w.mine));
    expect((await w.as(w.me).query(api.projects.listRepoLinks, {}))[0]).toMatchObject({ move_mark: mark, moved_count: 2 });
    expect((await w.as(w.me).query(api.projects.listRepoLinks, {}))[0].move_run).toBeUndefined();
  });

  test("a person's own 'no project' is never moved over", async () => {
    const { w } = await seeded();
    const none = await w.session({ git_remote_url: remote });
    await w.as(w.me).mutation(api.sessionProjects.setSessionProject, { session: String(none), project_id: null });
    expect(await previewOf(w)).toMatchObject({ count: 2 });
    await moveAll(w);
    expect((await w.row(none)).project_id).toBeUndefined();
  });

  test("a long history takes many pages, and each page reads only the repo's own sessions", async () => {
    const { w } = await seeded();
    const spellings = ["https://github.com/acme/app", "https://github.com/acme/app.git", "git@github.com:acme/app.git", "ssh://git@github.com/acme/app"];
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 260; i++) await ctx.db.insert("conversations", { user_id: w.me, is_private: false, agent_type: "claude_code", session_id: `r-${i}`, started_at: 1, updated_at: 1, message_count: 1, status: "completed", git_remote_url: spellings[i % 4] } as any);
      // A far larger pile of sessions in other repos and in none: a page never touches them.
      for (let i = 0; i < 900; i++) await ctx.db.insert("conversations", { user_id: w.me, is_private: false, agent_type: "claude_code", session_id: `o-${i}`, started_at: 1, updated_at: 1, message_count: 1, status: "completed", ...(i % 3 ? { git_remote_url: `https://github.com/other/repo${i % 40}` } : {}) } as any);
    });
    const link = await linkRow(w);
    const perPage: number[] = [];
    let position: string | null = null;
    // Count through the real run, page by page with the read counter on every page.
    await w.as(w.me).mutation(api.projects.previewRepoLinkMove, { ...ref(w), nonce: "n3" });
    let pages = 0;
    for (;;) {
      const r: any = await w.t.run(async (ctx) => {
        const c = counting(ctx);
        const next = await runPage(c.ctx as any, link._id, "count", position, "n3");
        return { next, reads: c.reads.conversations };
      });
      perPage.push(r.reads);
      pages++;
      position = r.next;
      if (!position) break;
    }
    expect(pages).toBeGreaterThan(2);
    for (const reads of perPage) expect(reads).toBeLessThanOrEqual(SCAN_ROWS + SCAN_JUMPS);
    // Every page together read the repo's rows and one row per other spelling stepped over, not the 1,100 sessions of the table.
    const total = perPage.reduce((a, b) => a + b, 0);
    expect(total).toBeLessThan(260 + 6 + 45 + 20);
    expect((await linkRow(w)).preview).toMatchObject({ nonce: "n3", count: 262, done: true });
    await moveAll(w);
    expect((await marked(w)).length).toBe(262);
  });

  test("more other remotes than one page may step over, sorted before the repo's own, are crossed by the hand-on position", async () => {
    const { w } = await seeded();
    const others = SCAN_JUMPS + 30;
    // "git@github.com:aaa" sorts before every spelling the repo has here: all of these sit ahead of them in the remote index.
    await w.t.run(async (ctx) => {
      for (let i = 0; i < others; i++) await ctx.db.insert("conversations", { user_id: w.me, is_private: false, agent_type: "claude_code", session_id: `a-${i}`, started_at: 1, updated_at: 1, message_count: 1, status: "completed", git_remote_url: `git@github.com:aaa/r${String(i).padStart(4, "0")}.git` } as any);
    });
    const target = { kind: "repo" as const, repo_key: REPO };
    const first = await w.t.run((ctx) => scanPage(ctx as any, w.me, target, null));
    // The first page spends its whole jump budget on other repos and hands on where it stopped, with no spelling of the repo's yet.
    expect(first).toMatchObject({ rows: [], read: SCAN_JUMPS });
    expect(JSON.parse(first.next!)).toEqual({ r: `git@github.com:aaa/r${String(SCAN_JUMPS - 1).padStart(4, "0")}.git` });
    // The next page starts from that position, not from the top: it crosses the rest and reaches the repo's own sessions.
    const second = await w.t.run((ctx) => scanPage(ctx as any, w.me, target, first.next));
    expect(second.read).toBeLessThan(SCAN_JUMPS + 10);
    expect(second.rows.length).toBeGreaterThan(0);
    expect((await previewOf(w)).count).toBe(2);
    await moveAll(w);
    expect((await marked(w)).length).toBe(2);
  });

  test("undo returns what the move placed, keeps what a person moved since, and clears the link's mark", async () => {
    const { w, mine, respelled } = await seeded();
    await moveAll(w);
    // A birth placement of a later session is not part of the move.
    const later = await w.create({ git_remote_url: remote });
    // One of the moved sessions is picked into another project by hand afterwards.
    await w.as(w.me).mutation(api.sessionProjects.setSessionProject, { session: String(respelled), project_id: w.mine2 });
    expect(String((await w.row(mine)).project_id)).toBe(String(w.mine));
    await w.as(w.me).mutation(api.projects.undoRepoLinkMove, ref(w));
    await until(w, (l) => !l.move_run);
    const back = await w.row(mine);
    expect(back.project_id).toBeUndefined();
    expect(back.project_via_link).toBeUndefined();
    expect(String((await w.row(respelled)).project_id)).toBe(String(w.mine2));
    expect(String((await w.row(later._id)).project_id)).toBe(String(w.mine));
    expect((await w.as(w.me).query(api.projects.listRepoLinks, {}))[0].move_mark).toBeUndefined();
    // Nothing is left to undo.
    expect(await w.as(w.me).mutation(api.projects.undoRepoLinkMove, ref(w))).toEqual({ started: false });
  });

  test("an undo page reads only the person's marked sessions, not every session of the project", async () => {
    const { w } = await seeded();
    await moveAll(w);
    // Teammates fill the project with their own sessions (none carry this person's marker).
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 300; i++) await ctx.db.insert("conversations", { user_id: w.stranger, is_private: false, agent_type: "claude_code", session_id: `t-${i}`, started_at: 1, updated_at: 1, message_count: 1, status: "active", project_id: w.mine } as any);
    });
    const link = await linkRow(w);
    await w.t.run((ctx) => ctx.db.patch(link._id, { move_run: "undoing", run_at: Date.now() }));
    const read = await w.t.run(async (ctx) => {
      const c = counting(ctx);
      const next = await runPage(c.ctx as any, link._id, "undo", null, undefined);
      return { next, reads: c.reads.conversations };
    });
    expect(read).toEqual({ next: null, reads: 2 });
    expect((await marked(w))).toHaveLength(0);
  });

  test("a second start is refused while a run's pages are going, and a dead run can be started again", async () => {
    const { w } = await seeded();
    const link = await linkRow(w);
    await w.t.run((ctx) => ctx.db.patch(link._id, { move_run: "moving", run_at: Date.now() }));
    await expect(w.as(w.me).mutation(api.projects.moveSessionsToRepoLink, ref(w))).rejects.toThrow("already running");
    await w.t.run((ctx) => ctx.db.patch(link._id, { run_at: Date.now() - 11 * 60 * 1000 }));
    await w.as(w.me).mutation(api.projects.moveSessionsToRepoLink, ref(w));
    await until(w, (l) => !l.move_run);
    expect((await linkRow(w)).moved_count).toBe(2);
  });

  test("a client is told when a run last ran, so it can tell a dead run from a live one", async () => {
    const { w } = await seeded();
    const link = await linkRow(w);
    expect((await w.as(w.me).query(api.projects.listRepoLinks, {}))[0].run_at).toBeUndefined();
    await w.t.run((ctx) => ctx.db.patch(link._id, { move_run: "moving", run_at: 12345 }));
    expect((await w.as(w.me).query(api.projects.listRepoLinks, {}))[0]).toMatchObject({ move_run: "moving", run_at: 12345 });
  });

  test("a dead run holds nothing: its link can be unlinked, handed on, counted again and undone, a live one cannot", async () => {
    const { w } = await seeded();
    const link = await linkRow(w);
    const stale = Date.now() - 11 * 60 * 1000;
    await w.t.run((ctx) => ctx.db.patch(link._id, { move_run: "moving", run_at: Date.now() }));
    await expect(w.as(w.me).mutation(api.projects.removeRepoLink, ref(w))).rejects.toThrow("Undo the move");
    await expect(w.link(w.mine2)).rejects.toThrow("Undo the move");
    await w.t.run((ctx) => ctx.db.patch(link._id, { run_at: stale }));
    expect((await w.link(w.mine2)).replaced_project_id).toBe(String(w.mine));
    await w.t.run((ctx) => ctx.db.patch(link._id, { move_run: "undoing", run_at: Date.now() }));
    await expect(w.as(w.me).mutation(api.projects.previewRepoLinkMove, { project_id: w.mine2, repo_key: REPO, nonce: "n" } as any)).resolves.toEqual({ started: false });
    await w.t.run((ctx) => ctx.db.patch(link._id, { run_at: stale }));
    expect((await w.as(w.me).mutation(api.projects.removeRepoLink, { project_id: w.mine2, repo_key: REPO } as any)).removed).toBe(true);
  });

  test("a dead run that left its marker can be undone again from the client's Undo", async () => {
    const { w } = await seeded();
    await moveAll(w);
    const link = await linkRow(w);
    await w.t.run((ctx) => ctx.db.patch(link._id, { move_run: "moving", run_at: Date.now() - 11 * 60 * 1000 }));
    await w.as(w.me).mutation(api.projects.undoRepoLinkMove, ref(w));
    await until(w, (l) => !l.move_run && !l.move_mark);
    expect(await marked(w)).toHaveLength(0);
  });

  test("a done project refuses the count and the move up front, and still lets a move made before be undone", async () => {
    const { w } = await seeded();
    await moveAll(w);
    await w.t.run((ctx) => ctx.db.patch(w.mine, { status: "done" } as any));
    await expect(w.as(w.me).mutation(api.projects.previewRepoLinkMove, { ...ref(w), nonce: "n" })).rejects.toThrow("This project is done");
    await expect(w.as(w.me).mutation(api.projects.moveSessionsToRepoLink, ref(w))).rejects.toThrow("This project is done");
    const link = await linkRow(w);
    expect(link.preview).toBeUndefined();
    expect(link.move_run).toBeUndefined();
    await w.as(w.me).mutation(api.projects.undoRepoLinkMove, ref(w));
    await until(w, (l) => !l.move_run && !l.move_mark);
    expect(await marked(w)).toHaveLength(0);
  });

  test("a project finished while its move runs takes nothing more, and a marker with nothing under it goes", async () => {
    const { w, mine } = await seeded();
    const link = await linkRow(w);
    await w.t.run((ctx) => ctx.db.patch(link._id, { move_run: "moving", run_at: Date.now(), move_mark: "move:7" }));
    await w.t.run((ctx) => ctx.db.patch(w.mine, { status: "done" } as any));
    expect(await w.t.run((ctx) => runPage(ctx as any, link._id, "move", null, undefined))).toBeNull();
    expect(await marked(w)).toHaveLength(0);
    expect(String((await w.row(mine)).project_id ?? "")).toBe("");
    const after = await linkRow(w);
    expect([after.project_id, after.move_run, after.move_mark, after.moved_count]).toEqual([w.mine, undefined, undefined, undefined]);
    // The same link moves once the project is open again.
    await w.t.run((ctx) => ctx.db.patch(w.mine, { status: "active" } as any));
    await moveAll(w);
    expect((await linkRow(w)).moved_count).toBe(2);
  });

  test("a move that died before moving anything holds nothing: its link can be unlinked", async () => {
    const { w } = await seeded();
    const link = await linkRow(w);
    await w.t.run((ctx) => ctx.db.patch(link._id, { move_run: "moving", run_at: Date.now() - 11 * 60 * 1000, move_mark: "move:7" }));
    expect((await w.as(w.me).mutation(api.projects.removeRepoLink, ref(w))).removed).toBe(true);
  });

  test("a link holding a move can be neither unlinked nor handed to another project, until it is undone", async () => {
    const { w } = await seeded();
    await moveAll(w);
    await expect(w.as(w.me).mutation(api.projects.removeRepoLink, ref(w))).rejects.toThrow("Undo the move");
    await expect(w.link(w.mine2)).rejects.toThrow("Undo the move");
    expect(await w.t.run((ctx) => ctx.db.query("project_repo_links").collect())).toHaveLength(1);
    await w.as(w.me).mutation(api.projects.undoRepoLinkMove, ref(w));
    await until(w, (l) => !l.move_run && !l.move_mark);
    expect((await w.link(w.mine2)).replaced_project_id).toBe(String(w.mine));
    expect((await w.as(w.me).mutation(api.projects.removeRepoLink, { project_id: w.mine2, repo_key: REPO } as any)).removed).toBe(true);
  });

  test("only the owner of a link can move, count or undo with it", async () => {
    const { w } = await seeded();
    await expect(w.as(w.stranger).mutation(api.projects.moveSessionsToRepoLink, ref(w))).rejects.toThrow("Link not found");
    await expect(w.as(w.stranger).mutation(api.projects.undoRepoLinkMove, ref(w))).rejects.toThrow("Link not found");
    await expect(w.as(w.stranger).mutation(api.projects.previewRepoLinkMove, { ...ref(w), nonce: "x" })).rejects.toThrow("Link not found");
  });

  test("a folder link is moved over its own folder's sessions on its machine alone", async () => {
    const w = await world();
    await w.device("box");
    await w.as(w.me).mutation(api.projects.setRepoLink, { project_id: w.mine, device_id: "box", folder_path: "/home/me/scratch" } as any);
    const here = await w.session({ git_root: "/home/me/scratch", project_path: "/home/me/scratch", owner_device_id: "box" });
    const viaPath = await w.session({ project_path: "/home/me/scratch", owner_device_id: "box" });
    const elsewhere = await w.session({ git_root: "/home/me/scratch", owner_device_id: "mac" });
    const other = await w.session({ git_root: "/home/me/other", owner_device_id: "box" });
    const ref = { project_id: w.mine, device_id: "box", folder_path: "/home/me/scratch" };
    await w.as(w.me).mutation(api.projects.previewRepoLinkMove, { ...ref, nonce: "f" });
    await until(w, (l) => l.preview?.done);
    expect((await linkRow(w)).preview).toMatchObject({ count: 2 });
    await w.as(w.me).mutation(api.projects.moveSessionsToRepoLink, ref);
    await until(w, (l) => !l.move_run);
    for (const id of [here, viaPath]) expect(String((await w.row(id)).project_id)).toBe(String(w.mine));
    for (const id of [elsewhere, other]) expect((await w.row(id)).project_id).toBeUndefined();
    expect((await linkRow(w)).moved_count).toBe(2);
  });
});

describe("what a link refuses", () => {
  test("a folder on a machine that is not the person's", async () => {
    const w = await world();
    await expect(w.as(w.me).mutation(api.projects.setRepoLink, { project_id: w.mine, device_id: "not-mine", folder_path: "/x" } as any)).rejects.toThrow("not yours");
    await w.t.run((ctx) => ctx.db.insert("devices", { user_id: w.stranger, device_id: "theirs", label: "t", platform: "linux", last_seen: 1 } as any));
    await expect(w.as(w.me).mutation(api.projects.setRepoLink, { project_id: w.mine, device_id: "theirs", folder_path: "/x" } as any)).rejects.toThrow("not yours");
  });

  test("a finished project places no new session", async () => {
    const w = await world();
    await w.link(w.mine);
    await w.t.run((ctx) => ctx.db.patch(w.mine, { status: "done" } as any));
    expect((await w.create({ git_remote_url: "https://github.com/acme/app" })).project_id).toBeUndefined();
    await w.t.run((ctx) => ctx.db.patch(w.mine, { status: "paused" } as any));
    expect(String((await w.create({ git_remote_url: "https://github.com/acme/app" })).project_id)).toBe(String(w.mine));
  });

  test("taking a session out of every project is recorded, so a link never places it later", async () => {
    const w = await world();
    await w.link(w.mine);
    const born = await w.create({ project_path: "/work/app" });
    expect(born.project_id).toBeUndefined();
    await w.as(w.me).mutation(api.sessionProjects.setSessionProject, { session: String(born._id), project_id: null });
    expect((await w.row(born._id)).project_via_link).toBe("none");
    // The remote shows up later in its first hour: the person's choice still wins.
    await w.t.mutation(api.conversations.updateProjectPath, { session_id: born.session_id, project_path: "/work/app", git_remote_url: "https://github.com/acme/app", api_token: TOKEN } as any);
    expect((await w.row(born._id)).project_id).toBeUndefined();
    await w.t.mutation(api.conversations.updateGitState, { conversation_id: String(born._id), git_remote_url: "https://github.com/acme/app", api_token: TOKEN } as any);
    expect((await w.row(born._id)).project_id).toBeUndefined();
  });

  test("a composer start with no target machine is placed by its folder link once its machine is known", async () => {
    const w = await world();
    await w.device("box");
    await w.as(w.me).mutation(api.projects.setRepoLink, { project_id: w.mine, device_id: "box", folder_path: "/home/me/scratch" } as any);
    const born = await w.create({ git_root: "/home/me/scratch", project_path: "/home/me/scratch" });
    expect(born.project_id).toBeUndefined();
    // The daemon that picks the start up reports itself: createConversation adopts the unowned row.
    await w.t.mutation(api.conversations.createConversation, { user_id: w.me, session_id: born.session_id, agent_type: "claude_code", project_path: "/home/me/scratch", owner_device_id: "box", api_token: TOKEN } as any);
    expect(String((await w.row(born._id)).project_id)).toBe(String(w.mine));
  });
});

describe("the link holds a repo key, never a remote", () => {
  test("a remote carrying credentials never reaches a stored link", async () => {
    const w = await world();
    const secret = ["hun", "ter2"].join("");
    await expect(w.link(w.mine, { repo_key: `https://me:${secret}@github.com/acme/app.git` })).rejects.toThrow("names no repo");
    await w.link(w.mine);
    const rows = await w.t.run((ctx) => ctx.db.query("project_repo_links").collect());
    expect(JSON.stringify(rows)).not.toContain(secret);
  });
});
