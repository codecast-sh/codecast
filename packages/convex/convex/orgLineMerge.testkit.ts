// The world a merge no role is behind runs in, shared by orgLineMerge's suites: one change-flow run of task ct-7 standing
// at a script station, with a green CI verdict and the reviewer's ship recorded in its attempt.
import { makeFakeDb, schemaIndexes } from "./testDb";
import schema from "./schema";

export const HOST = "u".repeat(31) + "h";
export const TEAM = "teams_acme" as any;
export const NOW = Date.now();
export const DAY = 86_400_000;
export const HEAD = "a".repeat(40);

export function solo(opts: { indexes?: boolean } = {}) {
  const tables: Record<string, any[]> = {
    users: [{ _id: HOST, name: "Host", email: "host@x.ai" }],
    team_memberships: [{ _id: "m1", user_id: HOST, team_id: TEAM, role: "admin", joined_at: 1 }],
    teams: [{ _id: TEAM, name: "Acme", features: { org: true } }],
    org_roles: [], anchors: [],
    conversations: [
      { _id: "conversations_hand", session_id: "hand", user_id: HOST, team_id: TEAM, status: "active", title: "Implement", agent_type: "claude_code", message_count: 1, updated_at: NOW, owner_device_id: "dev" },
      { _id: "conversations_rev", short_id: "jx7revw", session_id: "rev-agent-uuid", user_id: HOST, team_id: TEAM, status: "active", title: "Review", agent_type: "claude_code", message_count: 1, updated_at: NOW },
    ],
    tasks: [{ _id: "tasks_1", short_id: "ct-7", title: "Add the thing", status: "open", user_id: HOST, team_id: TEAM, workspace: `team:${TEAM}`, created_at: 1, updated_at: 1 }],
    // The composed graph the runner pushed at start: CI and Intent gate are script stations, the rest are sessions';
    // CI and the reviewer both lead to the gate.
    workflows: [{ _id: "workflows_change", user_id: HOST, name: "change", slug: "change", edges: [
      { from: "ci", to: "verdicts" }, { from: "review__review", to: "verdicts" }, { from: "verdicts", to: "intent_gate" },
    ], nodes: [
      { id: "ci", label: "CI", shape: "parallelogram", type: "command", script: "cast flow ci --pr 5 --dir \"$run_dir\"" },
      { id: "review__review", label: "Review", shape: "box", type: "agent", reviewer: true },
      { id: "verdicts", label: "Verdicts", shape: "tripleoctagon", type: "fanin" },
      { id: "intent_gate", label: "Land without asking?", shape: "parallelogram", type: "command", script: "bun gate.ts" },
      { id: "fix_review", label: "Address review", shape: "box", type: "agent", backend: "subject" },
      { id: "implement", label: "Implement", shape: "box", type: "agent" },
      { id: "rebase", label: "Rebase", shape: "parallelogram", type: "command", script: "@line/rebase.sh" },
    ] }],
    workflow_runs: [{ _id: "workflow_runs_1", user_id: HOST, task_id: "tasks_1", workflow_id: "workflows_change", primary_conversation_id: "conversations_hand", status: "running", workspace: `team:${TEAM}`, team_id: TEAM, runner_device: "dev",
      ci_verdict: { node_id: "ci", green: true, head_sha: HEAD, at: NOW, attempt: NOW },
      review_verdict: { node_id: "review__review", verdict: "ship", head_sha: HEAD, round: "r1", at: NOW, attempt: NOW },
      current_node_id: "intent_gate", node_statuses: [
        { node_id: "ci", status: "completed", outcome: "success", completed_at: NOW },
        { node_id: "review__review", status: "completed", outcome: "success", session_id: "rev", completed_at: NOW },
        { node_id: "intent_gate", status: "running" },
      ], created_at: NOW, updated_at: NOW }],
    session_decisions: [], projects: [], daemon_commands: [], managed_sessions: [],
    task_comments: [], pending_messages: [], org_role_history: [], org_changes: [], docs: [], counters: [], thread_reads: [], entity_subscriptions: [],
  };
  const db = makeFakeDb(tables, opts.indexes ? { indexes: schemaIndexes(schema as any) } : {});
  const ctx: any = { db, scheduler: { runAfter: async () => {} } };
  return { ctx, tables, run: () => tables.workflow_runs[0] };
}
// A gate card on the task, answered Ship by the host unless the test says otherwise.
export const card = (id: string, over: Record<string, any> = {}) => ({
  _id: id, short_id: id.replace("_", "-"), task_id: "tasks_1", status: "answered", answer_index: 0, options: [{ label: "Ship" }, { label: "Revise" }, { label: "Drop" }],
  answered_by: { kind: "user", id: HOST }, created_at: NOW - DAY, resolved_at: NOW - DAY, user_id: HOST, conversation_id: "conversations_hand", session_id: "hand", question: "Ship?", blocking: true, ...over,
});
