// The world codeChanges.tasks.test.ts and changeRules.test.ts run in: one task, one session and one branch, and changes, runs and presses
// made at a minute of it (docs/architecture/changes.md CH10).
import { api, internal } from "./_generated/api";
import { makeWorld, REPO } from "./codeChanges.testkit";
import { personAuthorized } from "./orgLineMerge";

export const T0 = 1_790_000_000_000;
const MIN = 60_000;
export const BRANCH = "feature-x";
export const at = (minute: number) => T0 + minute * MIN;
export const SHA = (c: string) => c.repeat(40);

export async function world() {
  const w = await makeWorld();
  const task = await w.task(w.ann);
  const session = await w.session(w.ann);
  const flow = await w.run((db) => db.insert("workflows", { user_id: w.ann, name: "Change", slug: "change", nodes: [], edges: [], source: "", created_at: T0, updated_at: T0 }));
  let n = 0;
  const change = (minute: number, more: Record<string, unknown> = {}) => w.run((db) => db.insert("code_changes", {
    short_id: `chg-${++n}`, user_id: w.ann, workspace: w.teamKey, team_id: w.team, title: `Change ${n}`, title_source: "person", source: "branch", repository: REPO, branch: BRANCH, task_id: task,
    started_at: at(minute), created_at: at(minute), updated_at: at(minute), ...more,
  })) as Promise<any>;
  const runOn = (minute: number, more: Record<string, unknown> = {}) => w.flowRun(w.ann, { task_id: task, repository: REPO, branch: BRANCH, workflow_id: flow, created_at: at(minute), updated_at: at(minute), ...more }) as Promise<any>;
  const press = (minute: number, more: Record<string, unknown> = {}) => w.run((db) => db.insert("change_approvals", { repository: REPO, files: [], user_id: w.ann, source: "ship_press", conversation_id: session, created_at: at(minute), ...more })) as Promise<any>;
  const on = <T>(fn: (ctx: any) => Promise<T>): Promise<T> => w.t.run((ctx) => fn(ctx)) as Promise<T>;
  /** A person's Drop, as the page and the CLI make it. */
  const drop = (ref: string) => w.t.mutation(api.codeChanges.dropFromCli, { api_token: w.tokenOf(w.ann), change: ref });
  const allowed = (id: any, head?: string) => on(async (ctx) => personAuthorized(ctx, await ctx.db.get(id), { head }).then((a) => a.why, (e: any) => String(e.message)));
  const get = (id: any) => on((ctx) => ctx.db.get(id)) as Promise<any>;
  /** The repository's approval gate, and what it says of a pull request or a run's landing now. */
  const gate = () => w.run((db) => db.insert("github_app_installations", { installation_id: 1, account_login: "acme", account_type: "Organization", account_id: 1, team_id: w.team, repository_selection: "all", approval_gate: [{ repository: REPO, judges_path: "JUDGES", mode: "required" }], created_at: T0, updated_at: T0 }));
  const status = async (of: { pr_number: number } | { run_id: any }, more: Record<string, unknown> = {}) => (await w.t.mutation(internal.changeApprovals.settle, { repository: REPO, ...of, head_sha: SHA("c"), judged: ["a.ts"], key: "k", whole_key: "whole", first_key: "k", ...more } as any)) as { state: string; description: string };
  return { ...w, gate, status, taskId: task, sessionId: session, flow, change, runOn, press, on, drop, allowed, get };
}
