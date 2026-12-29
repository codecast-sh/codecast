// Who reads a change and each row linked to it, that its readers never move, and what a public link shows
// (docs/architecture/changes.md CH14).
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import type { SharedCodeChange } from "@codecast/shared/contracts/codeChange";
import { REPO, makeWorld, type World } from "./codeChanges.testkit";
import { purgeAccountPass } from "./accountDelete";
import { projectDeployViews } from "./deploys";
import { deployLine, queueReaderFor } from "./deployTargetsState";
import { linkReaderFor, tasksMoved } from "./lib/access";
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { CODE_CHANGE_SIDE_EFFECTS } from "./lib/codeChangeDispatch";

const TOKEN = "0a1b2c3d-1111-4222-8333-444455556666";
const PRIVATE = { private: true };
const refused = (p: Promise<unknown>) => p.then(() => "went through", (e) => (e.data?.message ?? String(e)) as string);
const change = (w: World, more: Record<string, unknown> = {}): Promise<any> => w.run(async (db) => {
  const n = (await db.query("code_changes").collect()).length + 1;
  return db.insert("code_changes", { short_id: `chg-${n}`, user_id: w.ann, workspace: w.teamKey, team_id: w.team, title: `Change ${n}`, title_source: "person", source: "session", repository: REPO, started_at: 1, created_at: n, updated_at: n, ...more });
});
/** What a write scheduled has run: a timer of zero fires, then the function it started ends. */
const settled = async (w: World) => { await new Promise((r) => setTimeout(r, 20)); await w.t.finishInProgressScheduledFunctions(); };
const act = (w: World, who: string, name: string, args: unknown[]) => w.t.run((ctx) => CODE_CHANGE_SIDE_EFFECTS[name]!({ db: ctx.db, scheduler: ctx.scheduler, runMutation: ctx.runMutation } as any, who as any, args));

describe("reading one", () => {
  test("a change is its workspace's, by its page, its lists and the CLI alike", async () => {
    const w = await makeWorld();
    await change(w); await change(w, { workspace: `user:${w.ann}` });
    const see = async (who: string) => {
      const pages = await Promise.all(["chg-1", "chg-2", "CHG-1", "chg-9"].map(async (ref) => (await w.as(who).query(api.codeChanges.get, { ref }))?.short_id ?? null));
      const cli = await Promise.all(["chg-1", "chg-2"].map((ref) => refused(w.t.query(api.codeChanges.getFromCli, { api_token: w.tokenOf(who), change: ref }))));
      return { pages, cli, list: (await w.as(who).query(api.codeChanges.list, { workspace: w.teamKey })).map((c) => c.short_id) };
    };
    expect(await see(w.ann)).toEqual({ pages: ["chg-1", "chg-2", "chg-1", null], cli: ["went through", "went through"], list: ["chg-1"] });
    expect(await see(w.bob)).toEqual({ pages: ["chg-1", null, "chg-1", null], cli: ["went through", "chg-2 not found"], list: ["chg-1"] });
    expect(await see(w.eve)).toEqual({ pages: [null, null, null, null], cli: ["chg-1 not found", "chg-2 not found"], list: [] });
    expect(await w.t.query(api.codeChanges.get, { ref: "chg-1" })).toBeNull();
    expect(await w.t.query(api.codeChanges.list, { workspace: w.teamKey })).toEqual([]);
    for (const [verb, more] of [["updateFromCli", {}], ["linkFromCli", { task: null }], ["dropFromCli", {}]] as const) expect(await refused(w.t.mutation(api.codeChanges[verb], { api_token: w.tokenOf(w.eve), change: "chg-1", ...more } as any))).toBe("chg-1 not found");
    expect(await refused(w.t.mutation(api.codeChanges.noteFromCli, { api_token: w.tokenOf(w.eve), change: "chg-1", text: "hi" }))).toBe("chg-1 not found");
    expect(await refused(w.t.mutation(api.codeChanges.resolveFromCli, { api_token: w.tokenOf(w.bob), change: "chg-2", source: "named" }))).toBe("chg-2 not found");
    // Named, one its reader may read is taken from any folder.
    expect(await refused(w.t.mutation(api.codeChanges.resolveFromCli, { api_token: w.tokenOf(w.ann), change: "chg-2", source: "named", project_path: "/work/app" }))).toBe("went through");
  });

  test("every linked row is judged by its own rule", async () => {
    const w = await makeWorld();
    const secret = await w.session(w.ann, { is_private: true, team_visibility: undefined, title: "Secret plan" }), open = await w.session(w.ann, { title: "Shared work" });
    const mine = { workspace: `user:${w.ann}`, team_id: undefined };
    const id = await change(w, { writer_conversation_id: secret, asked_by_conversation_id: open, task_id: await w.task(w.ann, { ...mine, title: "Private task" }), pr_number: 5 });
    // Its owner is on that other team, so it is the change's to follow and Bob is told one is there.
    await w.run(async (db) => { await db.insert("team_memberships", { user_id: w.ann, team_id: w.other, role: "member", joined_at: 1 }); });
    await w.pull(5, { team_id: w.other, title: "Another team's pull" });
    await w.flowRun(w.ann, { change_id: id, ...mine, workflow_name: "Private run" });
    await w.flowRun(w.ann, { change_id: id, workflow_name: "Change" });
    await w.run(async (db) => {
      for (const conversation_id of [secret, open]) await db.insert("code_change_writers", { change_id: id, conversation_id, workspace: w.teamKey, paths: ["src/x.ts"], path_count: 1, commit_subject: "Do x", created_at: 1 });
      await db.insert("change_notes", { change_id: id, workspace: w.teamKey, user_id: w.ann, conversation_id: secret, kind: "note", text: "Said on the change", created_at: 1 });
      await db.insert("session_decisions", { user_id: w.ann, conversation_id: secret, change_id: id, short_id: "sd-1", question: "Ship it?", options: [{ label: "Ship" }], status: "pending", blocking: true, created_at: 1, asked_user_ids: [w.ann] } as any);
    });
    const page = (await w.as(w.bob).query(api.codeChanges.get, { ref: "chg-1" }))!;
    expect(page).toMatchObject({ task: PRIVATE, writer: PRIVATE, asked_by: { title: "Shared work" }, pr: PRIVATE, owner: "Ann" });
    // A card about the change is its readers' too, whichever session asked it.
    expect(page.decision).toMatchObject({ short_id: "sd-1", question: "Ship it?" });
    expect(page.runs).toEqual([expect.objectContaining({ workflow_name: "Change" }), { private: true, live: true }]);
    expect(page.writers).toEqual([PRIVATE as any, expect.objectContaining({ title: "Shared work", paths: ["src/x.ts"] })]);
    expect(page.notes).toEqual([expect.objectContaining({ text: "Said on the change", author: "Ann", session: PRIVATE as any })]);
    // Nothing of what is withheld is anywhere in the answer, its ids included.
    const said = JSON.stringify(page);
    for (const hidden of ["Secret plan", String(secret), "Private task", "Private run", "Another team's pull"]) expect(said).not.toContain(hidden);
    const owner = (await w.as(w.ann).query(api.codeChanges.get, { ref: "chg-1" }))!;
    expect(owner).toMatchObject({ task: { title: "Private task" }, writer: { title: "Secret plan" }, decision: { short_id: "sd-1", options: [{ label: "Ship" }] } });
    // A list names no session at all.
    expect(JSON.stringify(await w.as(w.ann).query(api.codeChanges.list, { workspace: w.teamKey }))).not.toContain(String(secret));
  });

  test("a deploy names a task only to the deploy's readers who may read it now, on its page, in its lists and in what came after", async () => {
    const w = await makeWorld();
    const task = await w.task(w.ann, { title: "Fire Bob before Friday" });
    const id = await change(w, { task_id: task, landed_at: 50 });
    const deploy = await w.run((db) => db.insert("deploys", { short_id: "dp-1", workspace: w.teamKey, team_id: w.team, target: "web", repository: REPO, status: "live", trigger: "person", source: "test", sha: "a".repeat(40), event_ids: [], commits: [{ sha: "a".repeat(40), subject: "Say why", task_ids: [task] }], carries: [{ change_id: id, task_id: task, how: "sent" }], created_at: 60, live_at: 61, updated_at: 61 }));
    const read = async () => {
      const page = await w.as(w.bob).query(api.deploys.get, { ref: "dp-1" });
      const list = await w.t.run((ctx) => projectDeployViews(ctx, { _id: "p", workspace: w.teamKey } as any, [REPO], 0, linkReaderFor(ctx, w.bob)));
      const line = await w.t.run(async (ctx) => deployLine(ctx, (await ctx.db.get(deploy)) as any, { conv: new Map(), task: new Map() }, null, await queueReaderFor(ctx, w.bob, w.team)));
      return { page, list, line };
    };
    const before = await read();
    for (const view of [before.page!, before.list[0]!]) expect([view.carries[0]!.task_title, view.after!.problems.map((p) => p.task_id)]).toEqual(["Fire Bob before Friday", [String(task)]]);
    for (const view of [before.page!, before.list[0]!]) expect(view.commits).toEqual([{ sha: "a".repeat(40), subject: "Say why", task_ids: [String(task)] }]);
    expect(before.line.tasks).toHaveLength(1);
    await w.run((db) => db.patch(task, { workspace: `user:${w.ann}` }));
    const after = await read();
    for (const hidden of ["Fire Bob", String(task), await w.ref(task)]) expect(JSON.stringify(after)).not.toContain(hidden);
    // The change is the team's still, and carries it.
    expect(after.page!.carries[0]).toMatchObject({ change_id: String(id), change_short_id: "chg-1", task_short_id: null, task_title: null });
    expect(after.page!.commits).toEqual([{ sha: "a".repeat(40), subject: "Say why" }]);
  });

  test("a landed one says its commits, its reach and what later changed it", async () => {
    const w = await makeWorld();
    const [sha, fix, hidden] = ["a", "b", "c"].map((c) => c.repeat(40)) as [string, string, string];
    const next = await change(w, { landed_at: 90, landed_sha: fix, title: "The fix" });
    const id = await change(w, { landed_at: 50, landed_sha: sha, landed_shas: [hidden, sha] });
    await w.run(async (db) => {
      const commit = { author_name: "a", author_email: "a@x", timestamp: 1, files_changed: 1, insertions: 1, deletions: 0, repository: REPO, files: [{ filename: "web/a.ts", status: "modified", additions: 1, deletions: 0, changes: 1 }] };
      await db.insert("commits", { ...commit, sha, message: "Say it plainly\n\nbody", team_id: w.team, main_at: 50 });
      await db.insert("commits", { ...commit, sha: hidden, message: "Hidden subject", team_id: w.other, main_at: 49 });
      await db.insert("landed_changes", { workspace: w.teamKey, repository: REPO, sha, subject: "s", landed_at: 50, fixed_by: [{ sha: fix, at: 90, lines: 2 }], recorded_at: 1 });
      for (const [name, paths, workspace] of [["web", ["web/**"], w.teamKey], ["api", ["api/**"], w.teamKey], ["theirs", ["web/**"], `team:${w.other}`]] as const) await db.insert("deploy_targets", { workspace, repository: REPO, name, runs: "push", live: { kind: "marker" }, policy: "press", paths, publisher_user_id: w.ann, published_at: 1, updated_at: 1 });
      await db.insert("deploys", { short_id: "dp-1", workspace: w.teamKey, target: "web", repository: REPO, status: "live", trigger: "person", source: "test", sha, cut_at: 50, event_ids: [], carries: [], created_at: 60, live_at: 61, updated_at: 61 });
    });
    const page = (await w.as(w.bob).query(api.codeChanges.get, { ref: "chg-2" }))!;
    expect(page._id).toBe(id);
    // Another team's row, which the change's owner is not on either, says neither its words nor its place.
    expect(page.commits).toEqual([{ sha: hidden, subject: null, at: null }, { sha, subject: "Say it plainly", at: 50 }]);
    // What it changed is not known here, so it may touch any of the team's targets.
    expect(page.reach!.targets.map((t) => [t.target, t.state])).toEqual([["api", "waiting"], ["web", "live"]]);
    expect([page.reach_read, page.deploys]).toEqual(["read", true]);
    // A push to a team its owner is on lands the change too: that row places it, and its words stay that team's.
    await w.run((db) => db.insert("team_memberships", { user_id: w.ann, team_id: w.other, role: "member", joined_at: 1 }));
    const both = (await w.as(w.bob).query(api.codeChanges.get, { ref: "chg-2" }))!;
    expect(both.commits[0]).toEqual({ sha: hidden, subject: null, at: 49 });
    expect(both.reach!.targets.map((t) => [t.target, t.state])).toEqual([["web", "live"]]);
    expect(page.later).toEqual([{ kind: "fixed", sha: fix, at: 90, change: { short_id: "chg-1", title: "The fix" } }]);
    await w.run((db) => db.patch(next, { workspace: `user:${w.ann}` }));
    expect((await w.as(w.bob).query(api.codeChanges.get, { ref: "chg-2" }))!.later).toEqual([{ kind: "fixed", sha: fix, at: 90, change: null }]);
  });

  test("the lists: reservations are in none, the shipped are paged by when they landed and the closed by when they were dropped", async () => {
    const w = await makeWorld();
    await change(w, { started_at: undefined });
    await change(w, { landed_at: 10, closed_at: 9 }); await change(w, { landed_at: 20 }); await change(w, { closed_at: 30, repository: "acme/other" });
    const list = async (args: Record<string, unknown> = {}) => (await w.as(w.bob).query(api.codeChanges.list, { workspace: w.teamKey, ...args })).map((c) => c.short_id);
    expect(await list()).toEqual(["chg-4", "chg-3", "chg-2"]);
    expect(await list({ repository: "Acme/Other" })).toEqual(["chg-4"]);
    const ended = async (who: string, how: "shipped" | "closed", numItems = 1, cursor: string | null = null) => w.as(who).query(api.codeChanges.finished, { workspace: w.teamKey, how, paginationOpts: { numItems, cursor } });
    const first = await ended(w.bob, "shipped");
    expect(first.page.map((c) => c.short_id)).toEqual(["chg-3"]);
    expect((await ended(w.bob, "shipped", 5, first.continueCursor)).page.map((c) => c.short_id)).toEqual(["chg-2"]);
    expect((await ended(w.bob, "closed", 5)).page.map((c) => c.short_id)).toEqual(["chg-4"]);
    expect((await ended(w.eve, "shipped", 5)).page).toEqual([]);
    const cli = (args: Record<string, unknown>) => w.t.query(api.codeChanges.listFromCli, { api_token: w.tokenOf(w.bob), workspace: w.teamKey, ...args } as any).then((rows) => rows.map((c) => c.short_id));
    expect([await cli({ mine: true }), await cli({ open: true }), await cli({ limit: 1 })]).toEqual([[], [], ["chg-4"]]);
  });
});

describe("a long history", () => {
  test("the open ones are listed however many were dropped or never started since, one whose pull request is closed among them", async () => {
    const w = await makeWorld();
    const base = { user_id: w.ann, workspace: w.teamKey, title: "x", title_source: "person", source: "session", repository: REPO, updated_at: 1 };
    const open = await change(w, {});
    const ref = await w.ref(open);
    await w.run(async (db) => {
      for (let i = 0; i < 301; i++) await db.insert("code_changes", { ...base, short_id: `chg-${1000 + i}`, created_at: 10 + i, updated_at: 10 + i, closed_at: 10 + i });
      for (let i = 0; i < 301; i++) await db.insert("code_changes", { ...base, short_id: `chg-${2000 + i}`, created_at: 10 + i, updated_at: 10 + i });
      await db.insert("code_changes", { ...base, short_id: "chg-3000", started_at: 1, created_at: 1, pr_number: 9 });
    });
    await w.pull(9, { state: "closed", closed_at: 5 });
    // Reservations take no place in either read, so an answer this short is the whole of what the workspace shows.
    expect((await w.as(w.bob).query(api.codeChanges.list, { workspace: w.teamKey })).map((c) => c.short_id)).toEqual(["chg-3000", ref]);
    const closed = await w.as(w.bob).query(api.codeChanges.finished, { workspace: w.teamKey, how: "closed", paginationOpts: { numItems: 5, cursor: null } });
    // Nor in the pages of the closed: those dropped before anything started were never shown.
    expect(closed.page).toEqual([]);
  });
});

describe("its readers", () => {
  /** Every row that carries the change's key. */
  const keys = (w: World, id: any) => w.run(async (db) => {
    const under = (table: string) => db.query(table).withIndex("by_change", (q: any) => q.eq("change_id", id)).collect();
    return [...new Set([await db.get(id), ...(await under("code_change_writers")), ...(await under("change_notes")), ...(await under("workflow_runs"))].map((r: any) => r.workspace))];
  });
  const withParts = async (w: World, more: Record<string, unknown>) => {
    const id = await change(w, more), workspace = (await w.row(id)).workspace;
    await w.run(async (db) => {
      await db.insert("code_change_writers", { change_id: id, conversation_id: more.writer_conversation_id, workspace, paths: [], path_count: 0, created_at: 1 });
      await db.insert("change_notes", { change_id: id, workspace, user_id: w.ann, kind: "note", text: "n", created_at: 1 });
    });
    await w.flowRun(w.ann, { change_id: id, workspace, status: "completed" });
    return id;
  };
  const show = (w: World, session: any, shared: boolean) => w.t.run(async (ctx) => { await patchConversationVisibility(ctx as any, (await ctx.db.get(session)) as any, (shared ? { is_private: false, team_visibility: "full" } : { is_private: true, team_visibility: "private" }) as any); });
  const moveTask = (w: World, task: any, workspace: string) => w.t.run(async (ctx) => { await ctx.db.patch(task, { workspace } as any); await tasksMoved(ctx as any, [task]); });

  test("are the team's for good once it was made there, whatever is hidden or unlinked since", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann), task = await w.task(w.ann);
    const id = await withParts(w, { writer_conversation_id: s, task_id: task });
    const acts = [
      () => show(w, s, false), () => moveTask(w, task, `user:${w.ann}`),
      () => w.t.mutation(api.codeChanges.linkFromCli, { api_token: w.tokenOf(w.bob), change: "chg-1", task: null }),
      () => show(w, s, true), () => moveTask(w, task, w.teamKey),
    ];
    for (const act of acts) {
      await act();
      await settled(w);
      expect(await keys(w, id)).toEqual([w.teamKey]);
      expect((await w.as(w.bob).query(api.codeChanges.get, { ref: "chg-1" }))?.short_id).toBe("chg-1");
    }
  });

  test("are its owner alone for good once it was made privately, whatever is shared or linked since", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann, { is_private: true, team_visibility: undefined }), task = await w.task(w.ann, { workspace: `user:${w.ann}`, team_id: undefined }), teams = await w.task(w.ann);
    const id = await withParts(w, { workspace: `user:${w.ann}`, team_id: undefined, writer_conversation_id: s, task_id: task, title: "Fire Bob before Friday" });
    for (const act of [() => show(w, s, true), () => moveTask(w, task, w.teamKey)]) {
      await act();
      await settled(w);
      expect(await keys(w, id)).toEqual([`user:${w.ann}`]);
      expect(await w.as(w.bob).query(api.codeChanges.get, { ref: "chg-1" })).toBeNull();
    }
    expect(await refused(w.t.mutation(api.codeChanges.linkFromCli, { api_token: w.tokenOf(w.ann), change: "chg-1", task: await w.ref(teams) }))).toContain("another workspace");
    // What is said on it from here is as private.
    await w.t.mutation(api.codeChanges.noteFromCli, { api_token: w.tokenOf(w.ann), change: "chg-1", text: "Not for Bob" });
    expect(await keys(w, id)).toEqual([`user:${w.ann}`]);
  });

  test("are not its owner once they have left the team", async () => {
    const w = await makeWorld();
    await change(w);
    await w.run(async (db) => { for (const m of await db.query("team_memberships").collect()) if (m.user_id === w.ann) await db.delete(m._id); });
    expect(await w.as(w.ann).query(api.codeChanges.get, { ref: "chg-1" })).toBeNull();
  });
});

describe("the public link", () => {
  test("shows the title, summary, stages and times, and names no session, machine, path, branch, repository or person", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann, { title: "Secret plan" });
    const id = await change(w, { title: "Faster sign in", summary: "People wait less.", summary_source: "person", branch: "secret-branch", worktree: "secret-tree", checkout_key: "dev-9:/Users/ann/secret", writer_conversation_id: s, pr_number: 6 });
    await w.pull(6, { title: "Pull title", author_github_username: "annhub" });
    await w.flowRun(w.ann, { change_id: id, status: "failed", fail_reason: "Cancelled by user (Ann)", runner_device: "dev-9", branch: "secret-branch", node_statuses: [{ node_id: "land", status: "failed", started_at: 5, result_preview: "secret output" }] });
    expect(await refused(act(w, w.eve, "shareCodeChange", ["chg-1", TOKEN]))).toBe("chg-1 not found");
    await act(w, w.bob, "shareCodeChange", ["chg-1", TOKEN]);
    const shared = (await w.t.query(api.codeChanges.getShared, { share_token: TOKEN })) as SharedCodeChange;
    expect(Object.keys(shared).sort()).toEqual(["closed_at", "created_at", "landed_at", "now", "reverted_at", "short_id", "stages", "started_at", "stopped_at", "summary", "title"]);
    expect(shared).toMatchObject({ short_id: "chg-1", title: "Faster sign in", summary: "People wait less.", now: { word: "stopped" } });
    expect(shared.stages.map((x) => Object.keys(x).filter((k) => k !== "note").sort().join())).toEqual(Array(5).fill("id,label,state"));
    const said = JSON.stringify(shared);
    for (const hidden of ["Ann", "ann", "secret", "Secret", "dev-9", "Pull title", "acme", String(s)]) expect(said).not.toContain(hidden);
    await act(w, w.ann, "shareCodeChange", ["chg-1", null]);
    expect(await w.t.query(api.codeChanges.getShared, { share_token: TOKEN })).toBeNull();
    expect(await w.t.query(api.codeChanges.getShared, { share_token: "chg-1" })).toBeNull();
  });

  test("a title worked out from files or a branch is not shown", async () => {
    const w = await makeWorld();
    await change(w, { title: "Edits to secret.ts", title_source: "files", share_token: TOKEN });
    expect((await w.t.query(api.codeChanges.getShared, { share_token: TOKEN }))!.title).toBe("A code change");
  });
});

describe("the CLI's routes", () => {
  test("platform staff turn recording on and off, and the next start follows it", async () => {
    const w = await makeWorld({ minting: false });
    const post = async (verb: string, body: Record<string, unknown>) => {
      const res = await w.t.fetch(`/cli/code-changes/${verb}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: w.tokenOf(w.ann), ...body }) });
      return [res.status, await res.json()] as [number, any];
    };
    const make = async (title: string) => (await post("resolve", { source: "named", title, repository: "acme/app", project_path: "/work/app" }))[0];
    expect((await post("switch", { which: "minting", on: true }))[0]).not.toBe(200);
    expect(await make("Before")).not.toBe(200);
    await w.run((db) => db.patch(w.ann, { staff: true }));
    expect(await post("switch", { which: "minting", on: true })).toEqual([200, { which: "minting", on: true }]);
    expect(await make("While on")).toBe(200);
    await post("switch", { which: "minting", on: false });
    expect(await make("After")).not.toBe(200);
    expect(await post("switch", { which: "minting", on: true, repositories: ["Acme/App", "acme/api"] })).toEqual([200, { which: "minting", on: true, repositories: ["acme/app", "acme/api"] }]);
    expect(await make("In one of them")).toBe(200);
    await post("switch", { which: "minting", on: true, repositories: ["acme/other"] });
    expect(await make("In none of them")).not.toBe(200);
    for (const bad of [{ which: "enforce", on: true, repositories: ["acme/app"] }, { which: "minting", on: true, repositories: [] }, { which: "minting", on: true, repositories: ["on"] }]) expect((await post("switch", bad))[0]).not.toBe(200);
  });

  test("answer on their paths, with a status that says why a call was refused", async () => {
    const w = await makeWorld();
    await change(w);
    const post = async (verb: string, body: Record<string, unknown>, who = w.bob) => {
      const res = await w.t.fetch(`/cli/code-changes/${verb}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: w.tokenOf(who), ...body }) });
      return [res.status, await res.json()] as [number, any];
    };
    expect((await post("list", { workspace: w.teamKey }))[1]).toMatchObject([{ short_id: "chg-1" }]);
    expect(await post("get", { change: "chg-1" })).toMatchObject([200, { short_id: "chg-1", owner: "Ann" }]);
    expect(await post("get", { change: "chg-1" }, w.eve)).toMatchObject([404, { error: "chg-1 not found" }]);
    expect(await post("update", { change: "chg-1", title: "Better" })).toMatchObject([200, { title: "Better" }]);
    expect(await post("note", { change: "chg-1", text: "Looks right", kind: "review" })).toMatchObject([200, { short_id: "chg-1" }]);
    const task = await w.ref(await w.task(w.ann));
    expect((await post("link", { change: "chg-1", task }))[1].task_id).toBeTruthy();
    expect((await post("link", { change: "chg-1", task: null }))[1].task_id).toBeUndefined();
    expect(await post("resolve", { source: "named", title: "New", project_path: "/work/app" }, w.ann)).toMatchObject([200, { made: true, short_id: expect.stringMatching(/^chg-/) }]);
    expect(await post("drop", { change: "chg-1" })).toMatchObject([200, { dropped: true }]);
    expect(await post("replaced", { change: "chg-1", by: "chg-9" })).toMatchObject([404, { error: "chg-9 not found" }]);
    expect(await post("resolve", { source: "named", change: "chg-1" })).toMatchObject([409, { code: "CONFLICT" }]);
  }, 120_000);
});

describe("the store's actions", () => {
  test("a person's words win over anything automatic, and the link and the drop go through one rule", async () => {
    const w = await makeWorld();
    const task = await w.task(w.ann), id = await change(w, { title: "feature-1", title_source: "branch", branch: "feature-1" });
    await act(w, w.bob, "updateCodeChange", [id, { title: "  Sign in\n faster " }]);
    await w.t.mutation(api.codeChanges.resolveFromCli, { api_token: w.tokenOf(w.ann), source: "branch", repository: REPO, branch: "feature-1", title: "Writer's title", summary: "Writer's summary", conversation_id: await w.session(w.ann) });
    expect(await w.row(id)).toMatchObject({ title: "Sign in faster", title_source: "person", summary: "Writer's summary", summary_source: "writer" });
    await act(w, w.bob, "linkCodeChangeTask", ["chg-1", await w.ref(task)]);
    expect((await w.row(id)).task_id).toBe(task);
    expect(await act(w, w.bob, "dropCodeChange", ["chg-1", "Not now"])).toMatchObject({ dropped: true });
    expect(await w.row(id)).toMatchObject({ closed_by: w.bob, closed_note: "Not now" });
  });
});

describe("deletion", () => {
  test("an account takes the changes of its own workspace, writers and notes with them, and leaves the team's", async () => {
    const w = await makeWorld();
    const s = await w.session(w.bob);
    const own = await change(w, { workspace: `user:${w.ann}` }), teams = await change(w);
    await w.run(async (db) => { for (const id of [own, teams]) { await db.insert("code_change_writers", { change_id: id, conversation_id: s, workspace: "x", paths: [], path_count: 0, created_at: 1 }); await db.insert("change_notes", { change_id: id, workspace: "x", user_id: w.ann, kind: "note", text: "n", created_at: 1 }); } });
    await w.t.run(async (ctx) => { while (await purgeAccountPass(ctx as any, w.ann)); });
    expect(await w.run(async (db) => [(await db.query("code_changes").collect()).map((c: any) => c._id), (await db.query("code_change_writers").collect()).length, (await db.query("change_notes").collect()).length])).toEqual([[teams], 1, 1]);
  });

  test("a temporary session a change points at becomes permanent", async () => {
    const w = await makeWorld();
    const s = await w.session(w.ann);
    const temp = await w.run((db) => db.insert("temporary_sessions", { conversation_id: s, user_id: w.ann, session_id: "s-1", phase: "active", created_at: 1, last_activity_at: 1 } as any)).catch((e) => String(e));
    if (typeof temp === "string" && temp.startsWith("Error")) throw new Error(temp);
    await w.t.mutation(api.codeChanges.resolveFromCli, { api_token: w.tokenOf(w.ann), source: "session", repository: REPO, conversation_id: s });
    expect(await w.row(temp)).toMatchObject({ phase: "permanent" });
  });
});
