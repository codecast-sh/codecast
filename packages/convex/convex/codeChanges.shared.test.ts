// A change's public link when what stands behind it is private (docs/architecture/changes.md CH14): its session, its task,
// its run and its pull request stay out of what a stranger reads, whatever state each puts the change in.
import { expect, test } from "bun:test";
import { api } from "./_generated/api";
import { REPO, makeWorld, type World } from "./codeChanges.testkit";
import { CODE_CHANGE_SIDE_EFFECTS } from "./lib/codeChangeDispatch";
import { writeObjectShareLink } from "./publicShare";

const TOKEN = "0a1b2c3d-1111-4222-8333-444455556666";
const read = async (w: World) => (await w.t.query(api.codeChanges.getShared, { share_token: TOKEN }))!;
const says = async (w: World) => { const { title, summary } = await read(w); return [title, summary]; };
const act = (w: World, name: string, args: unknown[]) => w.t.run((ctx) => CODE_CHANGE_SIDE_EFFECTS[name]!({ db: ctx.db, scheduler: ctx.scheduler, runMutation: ctx.runMutation } as any, w.ann as any, args));
const change = (w: World, more: Record<string, unknown> = {}): Promise<any> => w.run((db) => db.insert("code_changes", {
  short_id: "chg-1", user_id: w.ann, workspace: w.teamKey, team_id: w.team, title: "Faster search", title_source: "writer", source: "session", repository: REPO, started_at: 5, created_at: 4, updated_at: 6, ...more,
}));

test("a title or a summary that is another row's is never public: a task's, a pull request's, a commit's or the files'", async () => {
  for (const source of ["task", "pull_request", "files", "branch"]) {
    const w = await makeWorld();
    await change(w, { title: "Hidden wish", title_source: source, summary: "Edits src/secret.ts for @someone", summary_source: source });
    await act(w, "shareCodeChange", ["chg-1", TOKEN]);
    expect(await says(w)).toEqual(["A code change", null]);
  }
}, 120_000);

test("a link keeps the words it was turned on with until a person confirms new ones", async () => {
  const w = await makeWorld();
  const mine = { workspace: `user:${w.ann}`, team_id: undefined };
  const id = await change(w, { ...mine, repository: undefined, title: "Edits to secret.ts", title_source: "files", source: "named" });
  await act(w, "shareCodeChange", ["chg-1", TOKEN]);
  expect(await says(w)).toEqual(["A code change", null]);
  // Its next start names a private task and writes a summary.
  const task = await w.task(w.ann, { ...mine, title: "Hidden wish" });
  await w.t.mutation(api.codeChanges.resolveFromCli, { api_token: w.tokenOf(w.ann), change: "chg-1", source: "named", task_id: await w.ref(task), task_named: true, title: "Search in secret.ts", summary: "Touches /Users/someone/secret.ts" });
  expect(await w.row(id)).toMatchObject({ summary: "Touches /Users/someone/secret.ts" });
  expect(await says(w)).toEqual(["A code change", null]);
  await act(w, "updateCodeChange", ["chg-1", { title: "Faster search", summary: "Search answers sooner." }]);
  expect(await says(w)).toEqual(["A code change", null]);
  // The page is told what the link shows, and pressing the link it has again confirms the new words.
  const detail = () => w.as(w.ann).query(api.codeChanges.get, { ref: "chg-1" });
  expect((await detail())!.shared_words).toEqual({ title: "A code change", summary: null });
  await act(w, "shareCodeChange", ["chg-1", TOKEN]);
  expect(await says(w)).toEqual(["Faster search", "Search answers sooner."]);
  // Off, nothing is kept, and a list row never carries any of it.
  expect((await w.as(w.ann).query(api.codeChanges.list, { workspace: mine.workspace }))[0]).not.toHaveProperty("shared_words");
  await act(w, "shareCodeChange", ["chg-1", null]);
  expect((await w.row(id) as any).shared_words).toBeUndefined();
}, 120_000);

test("the share control's own switch confirms the same words", async () => {
  const w = await makeWorld();
  const id = await change(w, { summary: "Search answers sooner.", summary_source: "person" });
  await w.t.run((ctx) => writeObjectShareLink({ db: ctx.db as any }, w.ann as any, "change", String(id), TOKEN));
  expect(await says(w)).toEqual(["Faster search", "Search answers sooner."]);
}, 120_000);

test("it says when it went live, when a deploy failed or went back, and what a stage nobody recorded is", async () => {
  const sha = "d".repeat(40), now = Date.now(), at = (h: number) => now - h * 3_600_000;
  for (const [deploys, want] of [
    [[["live", 3]], { live_at: at(3) }],
    [[["live", 5], ["failed", 3]], { stopped_at: at(3) }],
    [[["live", 3], ["live", 2, "older"]], { live_at: at(3), stopped_at: at(2) }],
  ] as Array<[Array<[string, number, string?]>, Record<string, number>]>) {
    const w = await makeWorld();
    await change(w, { landed_at: at(4), landed_sha: sha, landed_shas: [sha], shared_words: { title: "Faster search", summary: null }, share_token: TOKEN });
    await w.run(async (db) => {
      await db.insert("deploy_targets", { workspace: w.teamKey, repository: REPO, name: "hidden-target", runs: "push", live: { kind: "marker" }, policy: "press", paths: [], publisher_user_id: w.ann, published_at: 1, updated_at: 1 });
      let n = 0;
      for (const [status, h, code] of deploys) await db.insert("deploys", {
        short_id: `dp-${++n}`, workspace: w.teamKey, target: "hidden-target", repository: REPO, status, trigger: "person", source: "test", event_ids: [], carries: [],
        sha: code || h > 4 ? String(n).repeat(40) : sha, cut_at: code || h > 4 ? at(9) : at(4), created_at: at(h) - 1, ...(status === "live" ? { live_at: at(h) } : { finished_at: at(h) }), updated_at: at(h),
      });
    });
    const shared = await read(w);
    expect({ live_at: shared.live_at, stopped_at: shared.stopped_at }).toEqual({ live_at: undefined, stopped_at: undefined, ...want });
    expect(shared.stages.find((s) => s.id === "check")).toMatchObject({ state: "unknown", note: "Not recorded" });
    expect(JSON.stringify(shared)).not.toMatch(/hidden|dp-\d/);
  }
}, 120_000);

test("a change with a private session and a private task shows a stranger neither, at any stage", async () => {
  const w = await makeWorld();
  const mine = { workspace: `user:${w.ann}`, team_id: undefined };
  const session = await w.session(w.ann, { is_private: true, team_visibility: undefined, team_id: undefined, title: "Hidden session", project_path: "/hidden/path" });
  const task = await w.task(w.ann, { ...mine, title: "Hidden task", description: "Hidden wish" });
  const id: any = await w.run(async (db) => {
    const change = await db.insert("code_changes", {
      short_id: "chg-1", user_id: w.ann, ...mine, title: "Faster search", title_source: "writer", summary: "Search answers sooner.", summary_source: "writer", source: "session", repository: REPO,
      branch: "hidden-branch", worktree: "hidden-tree", writer_conversation_id: session, asked_by_conversation_id: session, task_id: task, pr_number: 7, share_token: TOKEN, shared_words: { title: "Faster search", summary: "Search answers sooner." }, started_at: 5, created_at: 4, updated_at: 6,
    });
    await db.insert("code_change_writers", { change_id: change, conversation_id: session, workspace: mine.workspace, paths: ["hidden/file.ts"], path_count: 1, commit_subject: "Hidden commit", created_at: 1 });
    await db.insert("change_notes", { change_id: change, workspace: mine.workspace, user_id: w.ann, conversation_id: session, kind: "blocker", text: "Hidden note", created_at: 1 });
    return change;
  });
  await w.pull(7, { ...mine, user_id: w.ann, title: "Hidden pull", head_ref: "hidden-branch" });
  const run = await w.flowRun(w.ann, { ...mine, change_id: id, task_id: task, branch: "hidden-branch", runner_device: "hidden-device" });

  const at = (node_id: string, status = "running", more: Record<string, unknown> = {}) => ({ current_node_id: node_id, node_statuses: [{ node_id, status, started_at: 9, result_preview: "hidden output" }], ...more });
  const words: string[] = [];
  for (const patch of [
    at("check"),
    at("revise", "running", { waiting_on_session: { node_id: "revise", since: 9, blocked: true, conversation_id: session } }),
    at("land", "failed", { status: "failed", fail_reason: "Cancelled by user (Ann)" }),
    at("land", "failed", { status: "failed", fail_reason: "/hidden/path is gone on hidden-device" }),
  ]) {
    await w.run((db) => db.patch(run, patch));
    const shared = (await w.t.query(api.codeChanges.getShared, { share_token: TOKEN }))!;
    expect(shared).toMatchObject({ short_id: "chg-1", title: "Faster search", summary: "Search answers sooner.", created_at: 4, started_at: 5 });
    expect(shared.stages).toHaveLength(5);
    const said = JSON.stringify(shared);
    for (const hidden of [/hidden/i, /\bAnn\b/, /acme/i, /ct-\d/, new RegExp(String(session)), new RegExp(String(task))]) expect(said).not.toMatch(hidden);
    words.push(shared.now.word);
  }
  expect(words.slice(-2)).toEqual(["stopped", "stopped"]);

  // The link answers while it is on, and the moment it is off it says what an unknown one says.
  await w.run((db) => db.patch(id, { share_token: undefined }));
  expect(await w.t.query(api.codeChanges.getShared, { share_token: TOKEN })).toBeNull();
  expect(await w.t.query(api.codeChanges.getShared, { share_token: "ffffffff-1111-4222-8333-444455556666" })).toBeNull();
});

test.each(["running", "paused", "failed"] as const)("a run its readers may not read says no stage to a stranger: %s", async (status) => {
  const see = async (theirs: boolean) => {
    const w = await makeWorld();
    const id = await change(w);
    await act(w, "shareCodeChange", ["chg-1", TOKEN]);
    // A run carries its change's key; one that has another is nobody's to read through the change.
    await w.flowRun(theirs ? w.bob : w.ann, { change_id: id, workspace: theirs ? `user:${w.bob}` : w.teamKey, status, current_node_id: "review", node_statuses: [{ node_id: "review", status: status === "failed" ? "failed" : "running", label: "Review", started_at: 5 }], created_at: 5, ...(status === "failed" ? { stop_station: "review", fail_reason: "Changes asked" } : {}) });
    const after = await read(w);
    return [after.stages.find((s) => s.id === "check")!.state];
  };
  expect((await see(false))[0]).toBe(status === "failed" ? "failed" : "active");
  expect((await see(true))[0]).toBe("unknown");
});
