// The deploy-target tests' world (deployTargets.test.ts, deployTargetsCi.decides.test.ts): a team, its tokens and
// targets, and main's commits as a push stamps them. Synthetic data only.
import { makeFakeDb } from "./testDb";
import { hashToken } from "./apiTokens";
import { publish, view } from "./deployTargets";
import { stampMainOrder } from "./deployTargetsCi";

// Shaped like a server id, so the Deploys page's dispatch writes take it.
export const TEAM = "team1".padEnd(32, "0") as any;
export const WS = `team:${TEAM}`;
export const ME = "user_me";
export const TOKEN = "cast_targets_token";
export const BO = "user_bo";
export const BO_TOKEN = "cast_targets_token_bo";
export const REPO = "acme/app";
/** The test's own time. Each test takes it at its start (`beforeEach(takeNow)`): in
 *  one process over the whole suite, a time taken when this file loads is minutes old by the time a test runs. */
export let NOW = Date.now();
export function takeNow() { NOW = Date.now(); }

export const sha = (n: number) => String(n).padStart(2, "0").repeat(20);

/** The world; `role` is Ana's, who publishes: what the targets declare is an admin's to change (lib/targetPublish.ts). */
export async function seed(role: "admin" | "member" = "member") {
  return {
    users: [{ _id: ME, name: "Ana" }, { _id: BO, name: "Bo", email: "bo@acme.dev" }],
    api_tokens: [{ _id: "tok_1", user_id: ME, token_hash: await hashToken(TOKEN) }, { _id: "tok_2", user_id: BO, token_hash: await hashToken(BO_TOKEN) }],
    team_memberships: [{ _id: "m1", user_id: ME, team_id: TEAM, role }, { _id: "m2", user_id: BO, team_id: TEAM, role: "member" }],
    teams: [{ _id: TEAM, name: "Acme" }],
    devices: [
      ...["ana-mac", "old-mac", "box-0001", "a1b2c3d4e5f60718"].map((device_id, i) => ({ _id: i ? `dev_row_${i}` : "dev_row", user_id: ME, device_id })),
      { _id: "dev_row_bo", user_id: BO, device_id: "bo-box" },
    ],
    github_app_installations: [],
    repo_sources: [{ _id: "rs1", repository: REPO, team_id: TEAM }],
    conversations: [
      { _id: "conv_api_work", title: "Fix the totals", user_id: ME, team_id: TEAM },
      { _id: "conv_ui_work", title: "New checkout page", user_id: ME, team_id: TEAM },
    ],
    tasks: [{ _id: "task_a", short_id: "ct-7", title: "Totals round wrong", user_id: ME, team_id: TEAM, workspace: WS }],
    commits: [] as any[],
    commit_ci: [] as any[],
    deploy_targets: [] as any[],
    deploys: [] as any[],
    deploy_pauses: [] as any[],
    org_roles: [] as any[],
    ship_passes: [] as any[],
    external_events: [],
    event_groups: [],
    workflow_runs: [],
    signals: [],
    counters: [],
    daemon_commands: [] as any[],
    agent_tasks: [],
    projects: [],
  } as Record<string, any[]>;
}

export const ctxFor = (tables: Record<string, any[]>) =>
  ({ db: makeFakeDb(tables), auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => null } }) as any;

export const TARGETS = [
  { name: "backend", command: "./deploy-api.sh", runs: "here", live: { kind: "marker" }, policy: "press", paths: ["api/**"], ship_stage: "before_push" },
  { name: "web", runs: "push", live: { kind: "github-status", context: "acme - web" }, policy: "press", paths: ["web/**"] },
  { name: "cli", command: "gh workflow run release.yml", runs: "here", live: { kind: "json", url: "https://dl.acme.dev/latest.json", sha_field: "sourceCommit", version_field: "version" }, policy: "press", paths: ["cli/**"], ship_stage: "press" },
];

export async function published() {
  const t = await seed();
  const ctx = ctxFor(t);
  await (publish as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, repository: REPO, targets: TARGETS, device_id: "ana-mac", root: "/repo" });
  return { t, ctx };
}

/** Commits on main, in order, as a push stamps them. */
export async function pushMain(t: Record<string, any[]>, ctx: any, rows: Array<{ n: number; files: string[]; conv?: string; tasks?: string[] }>, at: number) {
  const ids = [];
  for (const r of rows) {
    const _id = `commit_${r.n}`;
    t.commits.push({
      _id, sha: sha(r.n), message: `change ${r.n}\n\nCodecast-Session: ${r.conv ?? ""}`, author_name: "Ana", author_email: "a@x", timestamp: at, files_changed: r.files.length, insertions: 0, deletions: 0,
      repository: REPO, team_id: TEAM, branch: "main", files: r.files.map((filename) => ({ filename, status: "modified", additions: 1, deletions: 0, changes: 1 })),
      ...(r.conv ? { conversation_id: r.conv } : {}), ...(r.tasks ? { task_ids: r.tasks } : {}),
    });
    ids.push(_id as any);
  }
  await stampMainOrder(ctx, ids, at);
}

export const viewOf = async (ctx: any, target?: string) => (await (view as any)._handler(ctx, { api_token: TOKEN, team_id: TEAM, ...(target ? { target } : {}) })).targets;
/** A repository's production controls as the view gives them, once per repository. */
export const productionOf = async (ctx: any, token = TOKEN) => (await (view as any)._handler(ctx, { api_token: token, team_id: TEAM })).productions.find((p: any) => p.repository === REPO);

