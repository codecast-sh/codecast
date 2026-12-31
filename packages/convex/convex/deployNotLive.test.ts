// Records today's current behavior (including a known gap) after Union's change
// flow ends at outer exit `notlive` (ct-118161):
// 1. Known gap: a later live deploy does NOT auto-complete a run stopped at outer
//    `notlive` (deployStopOf only matches `<prefix>__(failed|stuck|paused)`), so
//    the owner hears nothing. Recorded here so the gap stays visible until fixed.
// 2. Resuming the failed run at `deploy__wait` works via resumeFailedRunCore,
//    clears the stop blocker, and re-queues the run on its daemon.
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { hashToken } from "./apiTokens";
import { publish } from "./deployTargets";
import { stampMainOrder } from "./deployTargetsCi";
import { recordDeployMarker } from "./deploys";
import { completeRunsOnLive } from "./deployCarries";
import { resumeFailedRunCore } from "./failedRunResume";
import { deployStopOf } from "@codecast/shared/contracts/deployStop";

const TEAM = "team_u" as any;
const WS = `team:${TEAM}`;
const ME = "user_u";
const TOKEN = "cast_notlive_tok";
const REPO = "Union-AI/union-mobile";
const NOW = Date.now();
const SHA = "42dc50915b400000000000000000000000000001";

const node = (id: string, type: string, extra: Record<string, unknown> = {}) => ({ id, label: id, shape: "box", type, ...extra });
// Union's change.cast expanded: drive -> deploy (segment) -> live | notlive.
const UNION_CHANGE_GRAPH = {
  nodes: [
    node("start", "start"),
    node("drive__drive", "agent"),
    node("drive__merged", "command"),
    node("deploy", "conditional"),
    node("deploy__wait", "command", { script: 'cast flow await-deploy --merge "$run_dir/merge.json" --send ""', parks: true }),
    node("deploy__live", "command"),
    node("deploy__stuck", "command"),
    node("deploy__failed", "command"),
    node("live", "exit", { label: "Live", keep_subject: true }),
    node("notlive", "exit", { label: "Not live" }),
  ],
  edges: [
    { from: "start", to: "drive__drive" },
    { from: "drive__drive", to: "drive__merged", condition: "drive.json.outcome = merged" },
    { from: "drive__merged", to: "deploy", condition: "outcome = success" },
    { from: "deploy", to: "deploy__wait" },
    { from: "deploy__wait", to: "deploy__live", condition: "outcome = success" },
    { from: "deploy__wait", to: "deploy__stuck", condition: "outcome = failure and deploy__wait.exit_code = 5" },
    { from: "deploy__wait", to: "deploy__failed", condition: "outcome = failure and deploy__wait.exit_code != 4 and deploy__wait.exit_code != 5" },
    { from: "deploy__live", to: "live", condition: "outcome = success" },
    { from: "deploy__stuck", to: "notlive" },
    { from: "deploy__failed", to: "notlive" },
  ],
};

async function makeUnionWorld() {
  const t = {
    users: [{ _id: ME, name: "Ashot" }],
    api_tokens: [{ _id: "tok_u", user_id: ME, token_hash: await hashToken(TOKEN) }],
    team_memberships: [{ _id: "m_u", user_id: ME, team_id: TEAM, role: "admin" }],
    teams: [{ _id: TEAM, name: "Union" }],
    devices: [{ _id: "dev_row", device_id: "union-line-3", user_id: ME, online: true }],
    github_app_installations: [], commit_ci: [], ship_passes: [], external_events: [], event_groups: [], signals: [],
    counters: [], daemon_commands: [] as any[], agent_tasks: [], projects: [], pull_requests: [],
    repo_sources: [{ _id: "rs_u", repository: REPO, team_id: TEAM }],
    commits: [{ _id: "c_1", repository: REPO, team_id: TEAM, sha: SHA, branch: "main", main_at: NOW - 60_000, timestamp: NOW - 60_000, files: [{ filename: "outreach/backend/a.ts", status: "modified", additions: 1, deletions: 0, changes: 1 }] }],
    deploy_targets: [] as any[],
    deploys: [] as any[],
    workflows: [{ _id: "wf_union_change", user_id: ME, name: "change", label: "Change", ...UNION_CHANGE_GRAPH }],
    conversations: [{ _id: "conv_owner", user_id: ME, agent_type: "claude_code", status: "active", message_count: 5, title: "fix" }],
    tasks: [{ _id: "task_u", short_id: "ct-900", workspace: WS, status: "in_progress", execution_status: "blocked", execution_concerns: "Stopped: Deploy stuck", created_from_conversation: "conv_owner", conversation_ids: ["conv_owner"] }],
    pending_messages: [
      { _id: "pm_stop", conversation_id: "conv_owner", client_id: "run:run_notlive:end:abcd1234", content: "stopped at Not live", status: "delivered", from_user_id: ME, created_at: NOW - 20_000 },
    ] as any[],
    workflow_runs: [
      {
        _id: "run_notlive",
        user_id: ME,
        workflow_id: "wf_union_change",
        task_id: "task_u",
        workspace: WS,
        team_id: TEAM,
        runner_device: "union-line-3",
        status: "failed",
        current_node_id: "notlive",
        fail_reason: "Stopped: Deploy stuck: production is not live after 3h",
        spawner_conversation_id: "conv_owner",
        primary_conversation_id: "conv_owner",
        merge: { sha: SHA, branch: "codecast/change-ct-900", into: "main", at: NOW - 50_000 },
        node_statuses: [
          { node_id: "drive__drive", status: "completed", outcome: "success", started_at: NOW - 55_000, completed_at: NOW - 50_000 },
          { node_id: "deploy__wait", status: "failed", outcome: "failure", result_preview: "Deploy stuck: production is not live after 3h", started_at: NOW - 50_000, completed_at: NOW - 25_000 },
          { node_id: "notlive", status: "failed" },
        ],
        created_at: NOW - 60_000,
        updated_at: NOW - 25_000,
      },
    ],
  } as Record<string, any[]>;
  const db = makeFakeDb(t);
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => null } } as any;
  await (publish as any)._handler(ctx, {
    api_token: TOKEN, team_id: TEAM, repository: REPO,
    targets: [{ name: "production", runs: "here", live: { kind: "marker" }, policy: "auto", paths: ["outreach/backend/**"] }],
  });
  return { t, ctx };
}

describe("today's behavior after Union change flow stops at outer Not live", () => {
  test("known gap: when a deploy goes live later, deployStopOf does not match outer `notlive`, so completeRunsOnLive currently skips it", async () => {
    const { t, ctx } = await makeUnionWorld();
    const run = t.workflow_runs[0];
    // deployStopOf only matches `<prefix>__(failed|stuck|paused)`, not outer exit `notlive`.
    expect(deployStopOf(run)).toBeNull();

    await stampMainOrder(ctx, ["c_1" as any], NOW - 60_000);
    const deployId = await recordDeployMarker(ctx, {
      workspace: WS, team_id: TEAM, repository: REPO, target: "production", sha: SHA, status: "live", source: "test", at: NOW,
    });
    const res = await (completeRunsOnLive as any)._handler(ctx, { deploy: deployId });
    expect(res.completed).toEqual([]);
    expect(t.workflow_runs[0].status).toBe("failed");
    expect(t.workflow_runs[0].current_node_id).toBe("notlive");
    // No new pending message sent to conv_owner.
    expect(t.pending_messages.filter((m) => m.client_id === "run:run_notlive:live")).toEqual([]);
  });

  test("resuming at deploy__wait puts the failed run back to running, clears the task blocker, and queues the daemon", async () => {
    const { t, ctx } = await makeUnionWorld();
    const res = await resumeFailedRunCore(ctx, ME as any, "run_notlive" as any, "deploy__wait", {}, NOW);
    expect(res).toMatchObject({ run_id: "run_notlive", task: "ct-900", resumed_at: "deploy__wait", from_start: false });
    expect(t.workflow_runs[0]).toMatchObject({ status: "running", current_node_id: "deploy__wait", fresh_branch: true });
    expect(t.workflow_runs[0].fail_reason).toBeUndefined();
    expect(t.tasks[0].execution_status).toBeUndefined();
    expect(t.daemon_commands.some((c) => c.command === "run_workflow")).toBe(true);
  });
});
