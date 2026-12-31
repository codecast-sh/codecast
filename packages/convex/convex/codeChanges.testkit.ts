// The world the code change suites run in: two teammates and a stranger, one repository, and rows made with one line.
import { convexTest } from "convex-test";
import { hashToken } from "./apiTokens";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

export const REPO = "acme/app";
export const REMOTE = "git@github.com:acme/app.git";
const T0 = 1_790_000_000_000;

export type World = Awaited<ReturnType<typeof makeWorld>>;

export async function makeWorld(opts: { minting?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const db = ctx.db as any;
    const person = async (name: string) => {
      const id = await db.insert("users", { name });
      await db.insert("api_tokens", { user_id: id, token_hash: await hashToken(`tok_${name}`), name: "cli", created_at: T0, last_used_at: T0 });
      return id;
    };
    const [ann, bob, eve] = [await person("Ann"), await person("Bob"), await person("Eve")];
    const team = await db.insert("teams", { name: "Acme", created_at: T0, invite_code: "acme" });
    const other = await db.insert("teams", { name: "Other", created_at: T0, invite_code: "other" });
    for (const [user_id, team_id] of [[ann, team], [bob, team], [eve, other]]) await db.insert("team_memberships", { user_id, team_id, role: "member", joined_at: T0 });
    await db.insert("directory_team_mappings", { user_id: ann, path_prefix: "/work/app", team_id: team, auto_share: true, created_at: T0 });
    if (opts.minting !== false) await db.insert("system_config", { key: "change_minting", value: "on", updated_at: T0 });
    return { ann, bob, eve, team, other };
  });
  let n = 0;
  const run = <T>(fn: (db: any) => Promise<T>) => t.run((ctx) => fn(ctx.db as any)) as Promise<T>;
  const token = { [ids.ann]: "tok_Ann", [ids.bob]: "tok_Bob", [ids.eve]: "tok_Eve" } as Record<string, string>;
  return {
    t, ...ids, run,
    teamKey: `team:${ids.team}`,
    tokenOf: (who: string) => token[who]!,
    as: (who: string) => t.withIdentity({ subject: who }),
    session: (who: string, more: Record<string, unknown> = {}) => run((db) => db.insert("conversations", {
      user_id: who, team_id: ids.team, is_private: false, team_visibility: "full", agent_type: "claude_code", session_id: `s-${++n}`, title: `Session ${n}`,
      started_at: T0, updated_at: T0, message_count: 1, status: "active", git_remote_url: REMOTE, project_path: "/work/app", ...more,
    })),
    task: (who: string, more: Record<string, unknown> = {}) => run((db) => db.insert("tasks", {
      user_id: who, team_id: ids.team, workspace: `team:${ids.team}`, title: `Task ${++n}`, short_id: `ct-${100 + n}`, task_type: "task", priority: "medium", source: "human", status: "open", created_at: T0, updated_at: T0, ...more,
    })),
    pull: (number: number, more: Record<string, unknown> = {}) => run((db) => db.insert("pull_requests", {
      team_id: ids.team, github_pr_id: 9000 + number, repository: REPO, number, title: `Pull ${number}`, body: "What it does for people.\n\n## Notes", state: "open", author_github_username: "ann",
      head_ref: `feature-${number}`, head_repository: REPO, base_ref: "main", linked_session_ids: [], created_at: T0, updated_at: T0, ...more,
    })),
    /** A run as a start makes it: its change, when it has one, names it as the run that ships it now. */
    flowRun: (who: string, more: Record<string, unknown> = {}) => run(async (db) => {
      const id = await db.insert("workflow_runs", {
        user_id: who, workspace: `team:${ids.team}`, team_id: ids.team, workflow_name: "Change", status: "running", node_statuses: [], created_at: T0 + ++n, updated_at: T0 + n, ...more,
      });
      const change = more.change_id ? await db.get(more.change_id) : null;
      if (change) await db.patch(change._id, { current_run: id, started_at: change.started_at ?? 1 });
      return id;
    }),
    row: (id: any) => run((db) => db.get(id)),
    ref: async (id: any): Promise<string> => (await run<any>((db) => db.get(id))).short_id,
  };
}
