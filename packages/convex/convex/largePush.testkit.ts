// A repository whose pushes to main carry work: every commit names a task and the session that wrote it, and each task
// has a run and the events of earlier pushes, as a repository on a line has. Synthetic data only.
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";

export const REPO = "acme/app";
export const WS_REPO = { full_name: REPO, default_branch: "main" };
export const sha = (n: number) => n.toString(16).padStart(40, "0");

type Limits = NonNullable<Exclude<Parameters<typeof convexTest>[0], undefined>> extends infer O ? (O extends { transactionLimits?: infer L } ? L : never) : never;
const worlds: Array<ReturnType<typeof convexTest>> = [];

/** Cancel what a test left scheduled, so it never fires inside a later one. */
export async function stopWorlds(): Promise<void> {
  for (const t of worlds.splice(0)) await t.run(async (ctx) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
}

/** `tasks` tasks with their session, run and `events` past events each: ten kept on the task itself, the rest through links. */
export async function largeWorld(o: { tasks: number; events?: number; changes?: "live" | "ended"; limits?: Limits }) {
  const t = convexTest({ schema, modules: allModules, transactionLimits: (o.limits ?? true) as any });
  worlds.push(t);
  const { team, user } = await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" });
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@example.com" });
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1, visibility: "full" });
    await ctx.db.insert("github_app_installations", { team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all", installed_by_user_id: user });
    return { team: team as Id<"teams">, user: user as Id<"users"> };
  });
  const tasks: Id<"tasks">[] = [], sessions: Id<"conversations">[] = [];
  for (let k = 0; k < o.tasks; k++) await t.run(async (ctx: any) => {
    const session = await ctx.db.insert("conversations", { user_id: user, team_id: team, agent_type: "claude_code", session_id: `s-${k}`, title: `Session ${k}`, started_at: 1, updated_at: 1, message_count: 1, status: "active", is_private: false, team_visibility: "full", subtitle: "x".repeat(4_000) });
    const task = await ctx.db.insert("tasks", { user_id: user, team_id: team, workspace: `team:${team}`, short_id: `ct-${1000 + k}`, title: `Task ${k}`, description: "x".repeat(8_000), status: "open", priority: "medium", task_type: "task", source: "human", created_at: 1, updated_at: 1 });
    for (let e = 0; e < (o.events ?? 40); e++) {
      const own = e < 10;
      const id = await ctx.db.insert("external_events", { team_id: team, source: "github", repository: REPO, kind: "commit", title: `Earlier work ${e}`, summary: "x".repeat(600), dedupe_key: `commit:old-${k}-${e}`, created_at: 100 + e, ...(own ? { task_id: task } : {}) });
      if (!own) await ctx.db.insert("external_event_tasks", { event_id: id, task_id: task, created_at: 100 + e, team_id: team });
    }
    // Its change, landed by a run: still in its Deploy, or ended.
    if (o.changes) {
      const change = await ctx.db.insert("code_changes", { short_id: `chg-${1000 + k}`, user_id: user, workspace: `team:${team}`, title: `Change ${k}`, title_source: "branch", source: "run", repository: REPO, task_id: task, branch: `codecast/work-${k}`, started_at: 1, created_at: 1, updated_at: 1 });
      const landed = { repository: REPO, first_sha: sha(k || o.tasks), sha: sha(k || o.tasks), at: 1 };
      await ctx.db.insert("workflow_runs", { user_id: user, team_id: team, task_id: task, change_id: change, status: o.changes === "live" ? "running" : "completed", repository: REPO, branch: `codecast/work-${k}`, landing: landed, ...(o.changes === "ended" ? { merge: { sha: landed.sha, at: 1 } } : {}), node_statuses: Array.from({ length: 12 }, (_, i) => ({ node_id: `station_${i}`, status: "completed", result: "x".repeat(1_500) })), created_at: 1, updated_at: 1 });
    }
    sessions.push(session); tasks.push(task);
  });
  let deliveries = 0;
  const message = (n: number, k: number) => `Change ${n} of the app (ct-${1000 + k})\n\n${"Why it is so. ".repeat(60)}\n\nTask: ct-${1000 + k}\nCodecast-Session: ${sessions[k]}`;
  /** Commits `from`+1 to `from`+`count`, each on the task its number gives it. */
  const commits = (from: number, count: number, more: (n: number) => Record<string, unknown> = () => ({})) => Array.from({ length: count }, (_, i) => {
    const n = from + i + 1;
    return { id: sha(n), tree_id: sha(n + 1_000_000), distinct: true, message: message(n, n % o.tasks), timestamp: "2026-12-31T04:32:35Z", url: `https://github.com/${REPO}/commit/${sha(n)}`, author: { name: "Ana", email: "ana@example.com", username: "ana" }, committer: { name: "GitHub", email: "noreply@github.com", username: "web-flow" },
      added: [], removed: [], modified: Array.from({ length: 14 }, (_, f) => `packages/app/src/feature-${n % 7}/part-${f}.ts`), ...more(n) };
  });
  const payload = (from: number, rows: ReturnType<typeof commits>, pushedAt: number) => JSON.stringify({ ref: "refs/heads/main", before: sha(from), after: rows.at(-1)!.id, repository: { ...WS_REPO, pushed_at: pushedAt / 1000 }, pusher: { name: "ana" }, sender: { login: "ana", id: 5 }, commits: rows });
  /** A push's delivery as GitHub sends it, stored but not processed. */
  const store = async (body: string) => t.run((ctx) => ctx.db.insert("github_webhook_events", { delivery_id: `d-${++deliveries}`, event_type: "push", processed: false, created_at: Date.now(), payload: body }));
  const all = (table: any) => t.run((ctx) => ctx.db.query(table).collect()) as Promise<any[]>;
  const step = (event_id: Id<"github_webhook_events">, inline = true) => t.mutation(internal.githubWebhooks.processPushEvent, { event_id, ...(inline ? { inline } : {}) } as any) as Promise<any>;
  return { t, team, user, tasks, sessions, commits, payload, store, step, all };
}
