// The world the rules of code changes are tried in (changeRules.test.ts): a flow, two machines, and what a cast, a run
// and a person do in it, through the real mutations.
import { api } from "./_generated/api";
import { world } from "./changeAuthority.testkit";
import { REPO } from "./codeChanges.testkit";
import { tasksMoved } from "./lib/access";
import { changeForPull } from "./lib/codeChangePull";
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { mergeProofCore } from "./orgLineMerge";
import { patchPullRequest } from "./prShepherd";

export const BRANCH = "codecast/one";
export const SOURCE = `digraph change {\n  graph [label="Change", kind="line", takes="change,branch"]\n}`;
export const EVAL = `digraph evals {\n  graph [label="Evals", kind="segment", takes="branch"]\n}`;
const STATIONS = ["start", "build", "merge", "deploy", "exit"];
export const NODES = STATIONS.map((id) => ({ id, label: id, shape: "box", type: id === "start" || id === "exit" ? id : "command" }));
export const EDGES = STATIONS.slice(1).map((to, i) => ({ from: STATIONS[i], to }));
export const LIVE = new Set(["pending", "running", "paused"]);
export const TASK_ENDS = new Set(["done", "dropped"]);

/** What a refusal says. Anything thrown without words for a person is a fault, and fails the test. */
export const refused = (p: Promise<unknown>): Promise<string | null> => p.then(() => null, (e) => {
  const said = e.data?.message ?? (typeof e.data === "string" ? e.data : undefined) ?? (/live run|Unauthorized/.test(e.message ?? "") ? e.message : undefined);
  if (said === undefined) throw e;
  return said;
});

/** The world, and in it the newest run and pull request of what a walk started. */
export async function setUp() {
  const w = await world();
  await w.run(async (db) => {
    await db.patch(w.flow, { name: "change", team_id: w.team, source: SOURCE, nodes: NODES, edges: EDGES });
    await db.insert("devices", { user_id: w.ann, device_id: "mac", label: "Mac", platform: "darwin", cli_version: "999.0.0", local_project_roots: ["/work/app"], last_seen: Date.now() });
    await db.insert("devices", { user_id: w.ann, device_id: "old", label: "Old Mac", platform: "darwin", cli_version: "1.0.0", local_project_roots: ["/work/app"], last_seen: Date.now() });
  });
  const taskRef = await w.ref(w.taskId);
  const s = { run: null as any, pull: null as any };
  const drain = async () => { await new Promise((done) => setTimeout(done, 5)); await w.t.finishInProgressScheduledFunctions(); };
  const all = (table: string) => w.run((db) => db.query(table).collect()) as Promise<any[]>;
  const create = async (args: Record<string, unknown> = {}) => (await w.t.mutation(api.workflow_runs.createFromCli, { api_token: w.tokenOf(w.ann), workflow_name: "change", workflow_id: w.flow, spawner_session: w.sessionId, project_path: "/work/app", ...args } as any)) as any;
  /** `cast flow run` on a branch, for a task: what a current cast sends. */
  const cast = (more: Record<string, unknown> = {}, find: Record<string, unknown> = {}) => {
    const branch = (more.branch as string) ?? BRANCH, task_id = (more.task_id as string) ?? taskRef;
    return create({ task_id, branch, repository: REPO, find: { source: "branch", branch, repository: REPO, conversation_id: w.sessionId, task_id, task_named: true, ...find }, ...more });
  };
  /** The same from a cast that does not know changes: it says where it is, and names no change. */
  const oldCast = (more: Record<string, unknown> = {}) => create({ task_id: taskRef, branch: BRANCH, repository: REPO, ...more });
  const report = (run: any, more: Record<string, unknown> = {}) => w.t.mutation(api.workflow_runs.updateProgress, { api_token: w.tokenOf(w.ann), run_id: run, current_node_id: "build", node_id: "build", node_status: "running", run_status: "running", runner_device: "mac", ...more } as any) as Promise<any>;
  const stop = (run: any, at = "build") => report(run, { current_node_id: at, node_id: at, node_status: "failed", run_status: "failed", fail_reason: "Stopped: the tests fail" });
  const resume = (run: any, at = "build", more: Record<string, unknown> = {}) => refused(w.t.mutation(api.failedRunResume.resumeFromCli, { api_token: w.tokenOf(w.ann), run_id: run, at, ...more } as any));
  const closed = async (run: any): Promise<string | null> => w.on(async (ctx) => (await mergeProofCore(ctx, w.ann, String(run))).closed);
  /** A run's code reaches main and its last stations pass, as its runner reports them. */
  const landed = async (run: any, sha: string, ends = true) => {
    await w.run((db) => db.patch(run, { review_verdict: { node_id: "build", verdict: "ship", head_sha: sha, at: Date.now(), attempt: 0 } }));
    await w.t.mutation(api.orgLineMerge.record, { api_token: w.tokenOf(w.ann), run_id: run, sha, branch: BRANCH, into: "main", observed: true });
    if (ends) await report(run, { current_node_id: "exit", node_id: "exit", node_status: "completed", run_status: "completed" });
  };
  const switchTo = (value: string) => w.run(async (db) => db.patch((await db.query("system_config").collect()).find((c: any) => c.key === "change_minting")._id, { value }));
  const show = async (shown: boolean, conv: any = w.sessionId) => w.on(async (ctx) => patchConversationVisibility(ctx, await ctx.db.get(conv), shown ? { is_private: false, team_visibility: "full" } : { is_private: true, team_visibility: "private" }));
  const showTask = (shown: boolean, task: any = w.taskId) => w.on(async (ctx) => { await ctx.db.patch(task, { workspace: shown ? w.teamKey : `user:${w.ann}` }); await tasksMoved(ctx, [task]); });
  const link = (change: string, task: string | null) => refused(w.t.mutation(api.codeChanges.linkFromCli, { api_token: w.tokenOf(w.ann), change, task }));
  const onGitHub = (pull: any, state: "open" | "closed") => w.on(async (ctx) => { await patchPullRequest(ctx, pull, { state }); if (state === "open") await changeForPull(ctx, await ctx.db.get(pull), w.ann); });
  const changeOf = async (run: any) => { const row = await w.get(run); return row?.change_id ? w.get(row.change_id) : null; };
  const changes = () => all("code_changes");
  return { ...w, taskRef, s, drain, all, create, cast, oldCast, report, stop, resume, closed, landed, switchTo, show, showTask, link, onGitHub, changeOf, changes };
}
export type W = Awaited<ReturnType<typeof setUp>>;
