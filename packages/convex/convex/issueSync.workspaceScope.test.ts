// A tracker's ids are looked up inside the workspace of the source that brought
// them: two workspaces may hold the same issue id, each on its own task.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { internal } from "./_generated/api";

async function world() {
  const t = convexTest(schema as any, allModules as any);
  const ids: any = await t.run(async (ctx: any) => {
    const make = async (name: string) => {
      const user = await ctx.db.insert("users", { name, email: `${name}@example.com` });
      const team = await ctx.db.insert("teams", { name, created_at: 1, invite_code: name });
      await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1 });
      const workspace = `team:${team}`;
      const project = await ctx.db.insert("projects", { user_id: user, team_id: team, workspace, short_id: `pj-${name}`, title: name, status: "active", created_at: 1, updated_at: 1 });
      const sourceOf = (external_id: string) => ctx.db.insert("issue_sync_sources", { provider: "kaneo", kind: "project", external_id, name, project_id: project, user_id: user, team_id: team, workspace, status: "active", created_at: 1, updated_at: 1 });
      return { user, workspace, source: await sourceOf(`proj-${name}`), second: await sourceOf(`proj-${name}-2`) };
    };
    return { north: await make("north"), south: await make("south") };
  });
  const issue = (title: string, at: number, over: Record<string, any> = {}) => ({
    provider: "kaneo", id: "issue-1", identifier: "K-1", url: "https://k.example.com/1", project_id: "p", title, description: title,
    status: "open", labels: [], remote_updated_at: at, seen: { title, description: title, status: "open" }, ...over,
  });
  const apply = (source_id: any, i: any, over: Record<string, any> = {}) => t.mutation(internal.issueSync.applyRemote as any, { source_id, issue: i, ...over }) as Promise<any>;
  const rows = (table: string) => t.run(async (ctx: any) => await ctx.db.query(table).collect()) as Promise<any[]>;
  const patch = (id: any, p: any) => t.run(async (ctx: any) => { await ctx.db.patch(id, p); });
  const inWorkspace = async (workspace: string) => (await rows("tasks")).filter((r) => r.workspace === workspace);
  return { t, ids, issue, apply, rows, patch, inWorkspace };
}
const comment = (body: string, at: number) => ({ provider: "kaneo", id: "comment-1", issue_id: "issue-1", body, author: "Someone", created_at: at });

describe("an issue id in two workspaces", () => {
  test("a second workspace's source gets its own task and leaves the first one's as it was", async () => {
    const w = await world();
    await w.apply(w.ids.north.source, w.issue("North title", 10));
    const [before] = await w.rows("tasks");
    expect(await w.apply(w.ids.south.source, w.issue("South title", 20))).toMatchObject({ created: true });
    expect(await w.inWorkspace(w.ids.north.workspace)).toEqual([before]);
    expect((await w.inWorkspace(w.ids.south.workspace)).map((r) => r.title)).toEqual(["South title"]);
    // Each keeps following its own source.
    await w.apply(w.ids.north.source, w.issue("North again", 30));
    expect((await w.inWorkspace(w.ids.north.workspace)).map((r) => r.title)).toEqual(["North again"]);
    expect((await w.inWorkspace(w.ids.south.workspace)).map((r) => r.title)).toEqual(["South title"]);
  });

  test("a comment or a deletion from a second workspace does not reach the first one's task", async () => {
    const w = await world();
    await w.apply(w.ids.north.source, w.issue("North title", 10), { comments: [comment("North comment", 10)] });
    expect(await w.apply(w.ids.south.source, w.issue("x", 20), { comments: [comment("x", 20)], comment_only: true })).toEqual({ skipped: "no_task" });
    expect(await w.apply(w.ids.south.source, w.issue("x", 20, { deleted: true }))).toEqual({ skipped: "no_task" });
    await w.apply(w.ids.south.source, w.issue("South title", 30), { comments: [comment("South comment", 30)] });
    const [north] = await w.inWorkspace(w.ids.north.workspace);
    const said = await w.rows("task_comments");
    expect(north.status).toBe("open");
    expect(said.filter((c) => c.task_id === north._id).map((c) => c.text)).toEqual(["North comment"]);
    expect(said.map((c) => c.text).sort()).toEqual(["North comment", "South comment"]);
  });

  test("a parent is found in the source's own workspace only", async () => {
    const w = await world();
    await w.apply(w.ids.north.source, w.issue("Parent", 10));
    const child = w.issue("Child", 20, { id: "issue-2", parent_issue_id: "issue-1" });
    expect(await w.apply(w.ids.south.source, child)).toMatchObject({ parent_pending: true });
    const [south] = await w.inWorkspace(w.ids.south.workspace);
    expect(south.parent_id).toBeUndefined();
    await w.apply(w.ids.south.source, w.issue("South parent", 30));
    expect(await w.apply(w.ids.south.source, { ...child, remote_updated_at: 40 })).toMatchObject({ parent_pending: false });
  });
});

describe("one workspace keeps one task per issue", () => {
  test("a second source of the workspace takes over the task", async () => {
    const w = await world();
    await w.apply(w.ids.north.source, w.issue("First", 10));
    await w.apply(w.ids.north.second, w.issue("Second", 20));
    const tasks = await w.rows("tasks");
    expect(tasks.map((r) => [r.title, r.external.source_id])).toEqual([["Second", w.ids.north.second]]);
  });

  test("a task that became its owner's alone is still the one its source updates, from either source", async () => {
    const w = await world();
    await w.apply(w.ids.north.source, w.issue("First", 10));
    await w.patch((await w.rows("tasks"))[0]._id, { workspace: `user:${w.ids.north.user}` });
    await w.apply(w.ids.north.source, w.issue("Second", 20));
    await w.apply(w.ids.north.second, w.issue("Third", 30));
    expect((await w.rows("tasks")).map((r) => [r.title, r.workspace])).toEqual([["Third", `user:${w.ids.north.user}`]]);
  });

  test("a task whose source was removed is found again by a new source of the workspace", async () => {
    const w = await world();
    await w.apply(w.ids.north.source, w.issue("First", 10));
    const [task] = await w.rows("tasks");
    await w.patch(task._id, { external: { ...task.external, source_id: undefined } });
    await w.apply(w.ids.north.second, w.issue("Second", 20));
    expect((await w.rows("tasks")).map((r) => r.title)).toEqual(["Second"]);
  });
});

// An assignee reads the task, so a tracker's assignee is matched among the people of the task's own workspace.
describe("the person a tracker names as assignee", () => {
  const assigneeOf = async (w: Awaited<ReturnType<typeof world>>, over: Record<string, any>) => {
    await w.apply(w.ids.north.source, w.issue("North title", 10, over));
    return (await w.rows("tasks"))[0].assignee;
  };
  const addUser = (w: Awaited<ReturnType<typeof world>>, user: Record<string, any>) => w.t.run(async (ctx: any) => await ctx.db.insert("users", user)) as Promise<any>;

  test("is a teammate, by address, second address or login", async () => {
    for (const over of [{ assignee_email: "north@example.com" }, { assignee_email: "Second@Example.com" }, { assignee_login: "North-Hub" }]) {
      const w = await world();
      await w.patch(w.ids.north.user, { alternate_emails: ["second@example.com"], github_username: "north-hub" });
      expect(await assigneeOf(w, over)).toBe(w.ids.north.user);
    }
  });

  test("is nobody when only an account outside the team answers to it", async () => {
    for (const over of [{ assignee_email: "new-hire@north.dev" }, { assignee_login: "new-hire" }]) {
      const w = await world();
      await addUser(w, { name: "Someone", email: "new-hire@north.dev", github_username: "new-hire" });
      expect(await assigneeOf(w, over)).toBeUndefined();
    }
  });

  test("is still the teammate when an outside account carries the same address", async () => {
    const w = await world();
    await addUser(w, { name: "Someone", email: "shared@north.dev" });
    const mate = await addUser(w, { name: "Mate", email: "shared@north.dev" });
    await w.t.run(async (ctx: any) => { await ctx.db.insert("team_memberships", { user_id: mate, team_id: (await ctx.db.get(w.ids.north.source)).team_id, role: "member", joined_at: 1 }); });
    expect(await assigneeOf(w, { assignee_email: "shared@north.dev" })).toBe(mate);
  });

  test("in a personal workspace is its owner or nobody", async () => {
    for (const [email, own] of [["north@example.com", true], ["south@example.com", false]] as const) {
      const w = await world();
      const mine = `user:${w.ids.north.user}`;
      const { project_id } = await w.t.run(async (ctx: any) => await ctx.db.get(w.ids.north.source)) as any;
      await w.patch(project_id, { team_id: undefined, workspace: mine });
      await w.patch(w.ids.north.source, { team_id: undefined, workspace: mine });
      expect(await assigneeOf(w, { assignee_email: email })).toBe(own ? w.ids.north.user : undefined);
    }
  });
});
